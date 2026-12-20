//! codevalanche-pty-host — the NDJSON-over-stdio PTY host binary.
//!
//! Same protocol shape as the Level-1 `codevalanche-native-host`: the first frame
//! must be a version-matched `Hello`, oversized frames are a typed fatal,
//! unknown messages are per-message refusals, and stdin EOF is a mandatory
//! exit so a crashed client can never leave a live host — and therefore never
//! a live shell.
//!
//! Exit codes: 0 = clean shutdown (Shutdown message or stdin EOF);
//!             2 = session-terminal fatal (a Fatal frame was emitted first);
//!             3 = the platform cannot provide containment (no ConPTY / no job).

#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]

use std::io::BufRead;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::sync::{Arc, Condvar};

use codevalanche_pty_protocol::MAX_FRAME_BYTES;
use codevalanche_pty_protocol::{
    dimensions_are_valid, ClientMessage, ErrorCode, CAPABILITY_PTY_SESSION,
    CAPABILITY_PTY_STARTUP_ORDERING, PTY_PROTOCOL_VERSION,
};
use codevalanche_pty_protocol::{FatalCode, HostMessage};

use codevalanche_pty_host::platform;
use codevalanche_pty_host::registry::SessionRegistry;

/// One serialised writer for every thread that emits — session output arrives
/// from per-session threads while the main thread answers control messages,
/// and NDJSON only survives if frames never interleave mid-line.
struct FrameWriter {
    out: Mutex<std::io::Stdout>,
}

#[derive(Default)]
struct StartupState {
    ready: bool,
    cancelled: bool,
    next_ticket: u64,
    next_emit: u64,
}

/// Only conpty's independent emitter/reaper threads enter this barrier. Neither
/// the stdout writer nor a session lock is held while waiting for `opened`.
#[derive(Default)]
struct StartupGate {
    state: Mutex<StartupState>,
    changed: Condvar,
}

impl StartupGate {
    fn emit(&self, emit: impl FnOnce()) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        let ticket = state.next_ticket;
        state.next_ticket += 1;
        while !state.cancelled && (!state.ready || ticket != state.next_emit) {
            let Ok(next) = self.changed.wait(state) else {
                return;
            };
            state = next;
        }
        if state.cancelled {
            return;
        }
        drop(state);
        emit();
        if let Ok(mut state) = self.state.lock() {
            state.next_emit += 1;
        }
        self.changed.notify_all();
    }

    fn release(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.ready = true;
        }
        self.changed.notify_all();
    }

    fn cancel_pending(&self) {
        if let Ok(mut state) = self.state.lock() {
            if !state.ready {
                state.cancelled = true;
            }
        }
        self.changed.notify_all();
    }
}

struct PendingStartup(Arc<StartupGate>);
impl Drop for PendingStartup {
    fn drop(&mut self) {
        self.0.cancel_pending();
    }
}

impl FrameWriter {
    #[expect(
        clippy::expect_used,
        reason = "protocol messages contain only infallibly serializable values; stdout poison means frame serialization already panicked"
    )]
    fn emit(&self, message: &HostMessage) {
        let line = serde_json::to_string(message).expect("protocol types always serialize");
        let mut out = self.out.lock().expect("stdout mutex poisoned");
        // A host that cannot reach its client has no reason to live. Exiting
        // here also collects the shells, because the containment job dies with
        // the process.
        if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
            std::process::exit(0);
        }
    }
}

fn fatal(writer: &FrameWriter, code: FatalCode) -> ! {
    writer.emit(&HostMessage::Fatal { code });
    std::process::exit(2);
}

/// Reads one bounded frame. `None` on EOF. The byte budget is enforced DURING
/// the read, so a client cannot make the host buffer an unbounded line before
/// the check happens.
#[expect(
    clippy::indexing_slicing,
    reason = "take is either a newline position plus one or the buffer length, so it never exceeds available.len()"
)]
fn read_frame(input: &mut impl BufRead, writer: &FrameWriter) -> Option<Result<String, ()>> {
    let mut frame: Vec<u8> = Vec::new();
    loop {
        let available = match input.fill_buf() {
            Ok(buffer) => buffer,
            Err(_) => return None,
        };
        if available.is_empty() {
            return None;
        }
        let newline_at = available.iter().position(|byte| *byte == b'\n');
        let take = newline_at.map(|index| index + 1).unwrap_or(available.len());
        if frame.len() + take > MAX_FRAME_BYTES {
            fatal(writer, FatalCode::FrameTooLarge);
        }
        frame.extend_from_slice(&available[..take]);
        input.consume(take);
        if newline_at.is_some() {
            return Some(decode_frame(frame));
        }
    }
}

fn decode_frame(frame: Vec<u8>) -> Result<String, ()> {
    String::from_utf8(frame)
        .map(|frame| frame.trim_end().to_string())
        .map_err(|_| ())
}

fn refuse(writer: &FrameWriter, code: ErrorCode, id: Option<u64>, session_id: Option<String>) {
    writer.emit(&HostMessage::Error {
        code,
        id,
        session_id,
    });
}


#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test-owned mutexes and worker joins must remain unpoisoned and successful"
)]
mod startup_tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn wait_for_tickets(gate: &StartupGate, count: u64) {
        let deadline = Instant::now() + Duration::from_secs(1);
        while gate.state.lock().unwrap().next_ticket < count && Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert_eq!(gate.state.lock().unwrap().next_ticket, count);
    }

    #[test]
    fn early_output_and_exit_wait_for_opened_and_keep_sink_order() {
        let gate = Arc::new(StartupGate::default());
        let frames = Arc::new(Mutex::new(Vec::new()));
        let output = {
            let gate = Arc::clone(&gate);
            let frames = Arc::clone(&frames);
            std::thread::spawn(move || gate.emit(|| frames.lock().unwrap().push("output")))
        };
        wait_for_tickets(&gate, 1);
        let exit = {
            let gate = Arc::clone(&gate);
            let frames = Arc::clone(&frames);
            std::thread::spawn(move || gate.emit(|| frames.lock().unwrap().push("exited")))
        };
        wait_for_tickets(&gate, 2);
        assert!(frames.lock().unwrap().is_empty());
        frames.lock().unwrap().push("opened");
        gate.release();
        output.join().unwrap();
        exit.join().unwrap();
        assert_eq!(*frames.lock().unwrap(), ["opened", "output", "exited"]);
    }

    #[test]
    fn failed_startup_releases_its_waiting_worker() {
        let gate = Arc::new(StartupGate::default());
        let pending = PendingStartup(Arc::clone(&gate));
        let (sent, done) = std::sync::mpsc::channel();
        let worker = {
            let gate = Arc::clone(&gate);
            std::thread::spawn(move || {
                gate.emit(|| panic!("a refused provisional session cannot emit output"));
                sent.send(()).unwrap();
            })
        };
        wait_for_tickets(&gate, 1);
        drop(pending);
        done.recv_timeout(Duration::from_secs(1)).unwrap();
        worker.join().unwrap();
    }
}

fn main() {
    if platform::run_session_helper() { return; }
    let writer = Arc::new(FrameWriter {
        out: Mutex::new(std::io::stdout()),
    });

    // The selected backend establishes its host lifetime authority before
    // accepting a client. Windows retains kill-on-close containment jobs;
    // POSIX starts an independent, pipe-leased guardian for each session.
    let containment = match platform::prepare_host_lifetime() {
        Some(job) => job,
        None => {
            writer.emit(&HostMessage::Fatal {
                code: platform::unavailable_fatal_code(),
            });
            std::process::exit(3);
        }
    };
    // Windows owns a job here; POSIX session guardians own their own leases.
    let _containment_guard = containment;

    let stdin = std::io::stdin();
    let mut input = stdin.lock();

    let first = match read_frame(&mut input, &writer) {
        Some(Ok(frame)) => frame,
        Some(Err(())) => fatal(&writer, FatalCode::HandshakeRequired),
        None => std::process::exit(0),
    };
    match serde_json::from_str::<ClientMessage>(&first) {
        Ok(ClientMessage::Hello {
            protocol_version,
            client: _,
        }) => {
            if protocol_version != PTY_PROTOCOL_VERSION {
                fatal(&writer, FatalCode::ProtocolVersionUnsupported);
            }
            writer.emit(&HostMessage::HelloAck {
                protocol_version: PTY_PROTOCOL_VERSION,
                host: "codevalanche-pty-host".to_string(),
                host_version: env!("CARGO_PKG_VERSION").to_string(),
                capabilities: [vec![
                    CAPABILITY_PTY_SESSION.to_string(),
                    CAPABILITY_PTY_STARTUP_ORDERING.to_string(),
                ], platform::extra_capabilities()].concat(),
                pid: std::process::id(),
            });
        }
        _ => fatal(&writer, FatalCode::HandshakeRequired),
    }

    let registry = Arc::new(SessionRegistry::new());
    let next_session = AtomicU64::new(1);

    while let Some(frame) = read_frame(&mut input, &writer) {
        let frame = match frame {
            Ok(frame) => frame,
            Err(()) => {
                refuse(&writer, ErrorCode::MalformedFrame, None, None);
                continue;
            }
        };
        if frame.is_empty() {
            continue;
        }
        match serde_json::from_str::<ClientMessage>(&frame) {
            Ok(ClientMessage::Ping { id }) => writer.emit(&HostMessage::Pong { id }),

            Ok(ClientMessage::Open {
                id,
                command,
                args,
                cwd,
                cols,
                rows,
                env,
            }) => {
                if !dimensions_are_valid(cols, rows) {
                    refuse(&writer, ErrorCode::InvalidDimensions, Some(id), None);
                    continue;
                }
                // The child receives EXACTLY this list (empty = empty, never
                // inherited), so an entry no environment block can represent is
                // refused before any spawn rather than dropped or mangled.
                if !platform::environment_entries_are_valid(&env) {
                    refuse(&writer, ErrorCode::InvalidEnvironment, Some(id), None);
                    continue;
                }
                if let Err(code) = codevalanche_pty_host::registry::validate_open_arguments(
                    &command,
                    &args,
                    cwd.as_deref(),
                ) {
                    refuse(&writer, code, Some(id), None);
                    continue;
                }
                if !registry.has_capacity() {
                    refuse(&writer, ErrorCode::SessionLimitReached, Some(id), None);
                    continue;
                }
                let session_id = format!("pty-{}", next_session.fetch_add(1, Ordering::SeqCst));
                let sink_writer = Arc::clone(&writer);
                let startup = Arc::new(StartupGate::default());
                let _pending_startup = PendingStartup(Arc::clone(&startup));
                let sink_startup = Arc::clone(&startup);
                let sink: platform::FrameSink = Arc::new(move |message: HostMessage| {
                    sink_startup.emit(|| sink_writer.emit(&message))
                });
                match platform::spawn(
                    session_id.clone(),
                    &command,
                    &args,
                    cwd.as_deref(),
                    cols,
                    rows,
                    &env,
                    sink,
                ) {
                    Ok(session) => {
                        let pid = codevalanche_pty_host::registry::ManagedSession::pid(&*session);
                        if let Err(code) = registry.insert(session.clone()) {
                            // Lost the admission race: collect what we made
                            // rather than let it run unregistered.
                            startup.cancel_pending();
                            codevalanche_pty_host::registry::ManagedSession::close(&*session);
                            refuse(&writer, code, Some(id), None);
                            continue;
                        }
                        writer.emit(&HostMessage::Opened {
                            id,
                            session_id,
                            pid,
                        });
                        startup.release();
                    }
                    Err(platform::SpawnError::Containment) => {
                        refuse(&writer, ErrorCode::SpawnFailed, Some(id), None)
                    }
                    Err(platform::SpawnError::Spawn) => {
                        refuse(&writer, ErrorCode::SpawnFailed, Some(id), None)
                    }
                }
            }

            Ok(ClientMessage::Write {
                id,
                session_id,
                data_base64,
            }) => match registry.write(&session_id, &data_base64) {
                Ok(()) => writer.emit(&HostMessage::Ack { id }),
                Err(code) => refuse(&writer, code, Some(id), Some(session_id)),
            },

            Ok(ClientMessage::Resize {
                id,
                session_id,
                cols,
                rows,
            }) => match registry.resize(&session_id, cols, rows) {
                Ok(()) => writer.emit(&HostMessage::Ack { id }),
                Err(code) => refuse(&writer, code, Some(id), Some(session_id)),
            },

            Ok(ClientMessage::Interrupt { id, session_id }) => {
                match registry.interrupt(&session_id) {
                    Ok(()) => writer.emit(&HostMessage::Ack { id }),
                    Err(code) => refuse(&writer, code, Some(id), Some(session_id)),
                }
            }

            Ok(ClientMessage::Terminate { id, session_id }) => {
                match registry.terminate(&session_id) {
                    Ok(terminated) => writer.emit(&HostMessage::Terminated {
                        id,
                        session_id,
                        terminated,
                    }),
                    Err(code) => refuse(&writer, code, Some(id), Some(session_id)),
                }
            }

            Ok(ClientMessage::Close { id, session_id }) => match registry.close(&session_id) {
                Ok(()) => writer.emit(&HostMessage::Closed { id, session_id }),
                Err(code) => refuse(&writer, code, Some(id), Some(session_id)),
            },

            Ok(ClientMessage::Stats { id, session_id }) => match registry.stats(&session_id) {
                Ok(stats) => writer.emit(&HostMessage::StatsReport {
                    id,
                    session_id,
                    alive: stats.alive,
                    total_bytes_from_child: stats.total_bytes_from_child,
                    delivered_bytes: stats.delivered_bytes,
                    dropped_bytes: stats.dropped_bytes,
                    buffered_bytes: stats.buffered_bytes,
                    peak_buffered_bytes: stats.peak_buffered_bytes,
                    buffer_capacity_bytes: stats.buffer_capacity_bytes,
                }),
                Err(code) => refuse(&writer, code, Some(id), Some(session_id)),
            },

            Ok(ClientMessage::Shutdown { id }) => {
                if !registry.close_all() {
                    refuse(&writer, ErrorCode::TerminateFailed, Some(id), None);
                    std::process::exit(2);
                }
                writer.emit(&HostMessage::Ack { id });
                std::process::exit(0);
            }

            Ok(ClientMessage::Hello { .. }) => {
                refuse(&writer, ErrorCode::UnknownMessageType, None, None)
            }

            Err(_) => {
                let id = serde_json::from_str::<serde_json::Value>(&frame)
                    .ok()
                    .and_then(|value| value.get("id").and_then(|id| id.as_u64()));
                let code = if frame.starts_with('{') && frame.contains("\"type\"") {
                    ErrorCode::UnknownMessageType
                } else {
                    ErrorCode::MalformedFrame
                };
                refuse(&writer, code, id, None);
            }
        }
    }

    // stdin EOF: the client is gone. Collect every session explicitly, then
    // exit — at which point the containment job collects anything cooperative
    // teardown missed.
    std::process::exit(if registry.close_all() { 0 } else { 2 });
}

#[cfg(test)]
mod frame_tests {
    use super::{decode_frame, read_frame, FrameWriter};
    use std::io::{BufReader, Cursor};
    use std::sync::Mutex;

    #[test]
    fn malformed_utf8_cannot_be_repaired_into_a_different_shell_command() {
        let mut frame = br#"{"type":"open","id":1,"command":"echo "#.to_vec();
        frame.push(0xff);
        frame.extend_from_slice(br#"","cols":80,"rows":24}"#);
        assert!(decode_frame(frame).is_err());
    }

    #[test]
    fn malformed_utf8_does_not_consume_the_next_bounded_frame() {
        let writer = FrameWriter {
            out: Mutex::new(std::io::stdout()),
        };
        let mut input =
            BufReader::with_capacity(1, Cursor::new(b"\xff\n{\"type\":\"ping\",\"id\":7}\n"));
        assert_eq!(read_frame(&mut input, &writer), Some(Err(())));
        assert_eq!(
            read_frame(&mut input, &writer),
            Some(Ok(r#"{"type":"ping","id":7}"#.to_owned()))
        );
        assert_eq!(read_frame(&mut input, &writer), None);
    }
}

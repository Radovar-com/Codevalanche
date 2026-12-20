//! Exercise the production readers without requiring platform input permissions.
#![allow(dead_code)]

pub(crate) use codevalanche_computer_use_host as native_host;
use native_host::{ComputerUseBackend, ComputerUseGrantStore, ComputerUseHost, UnavailableBackend};
use std::io::{self, BufRead, BufReader, Cursor, Read};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

#[path = "../src/control_protocol.rs"]
mod control_protocol;
#[path = "../src/control_supervisor.rs"]
mod control_supervisor;
#[path = "../src/stdio_lifecycle.rs"]
mod stdio_lifecycle;

const FRAME_LIMIT: usize = 16 * 1024 * 1024;
const HELLO: &str = r#"{"protocolVersion":"codevalanche.computer-use@1","requestId":"frame-probe","runId":"run","turnId":"turn","request":{"type":"hello"}}"#;

#[derive(Clone, Copy, Debug)]
enum Transport {
    Direct,
    EmergencyStop,
    Lifecycle,
}

fn run(transport: Transport, input: Vec<u8>) -> (io::Result<()>, Vec<u8>) {
    run_reader(transport, Cursor::new(input))
}

fn run_reader<R: BufRead + Send + 'static>(
    transport: Transport,
    reader: R,
) -> (io::Result<()>, Vec<u8>) {
    let directory = tempfile::tempdir().unwrap();
    let grants = ComputerUseGrantStore::empty(directory.path().join("rules.json"));
    let mut host = ComputerUseHost::new(UnavailableBackend::new(), grants);
    let mut output = Vec::new();
    let result = match transport {
        Transport::Direct => native_host::run_ndjson(reader, &mut output, &mut host),
        Transport::EmergencyStop => {
            native_host::run_ndjson_with_emergency_stop(reader, &mut output, &mut host)
        }
        Transport::Lifecycle => {
            stdio_lifecycle::run_stdio_lifecycle(reader, &mut output, &mut host, None)
                .map(|_| ())
                .map_err(|error| error.error)
        }
    };
    (result, output)
}

fn padded_hello(bytes: usize, newline: bool) -> Vec<u8> {
    let mut input = HELLO.as_bytes().to_vec();
    input.resize(bytes - usize::from(newline), b' ');
    if newline {
        input.push(b'\n');
    }
    input
}

#[test]
fn oversized_terminated_request_frames_are_refused_before_dispatch() {
    let mut accepted = Vec::new();
    for transport in [
        Transport::Direct,
        Transport::EmergencyStop,
        Transport::Lifecycle,
    ] {
        let (result, output) = run(transport, padded_hello(FRAME_LIMIT + 1, true));
        match result {
            Ok(()) => accepted.push(transport),
            Err(error) => {
                assert_eq!(error.kind(), io::ErrorKind::InvalidData);
                assert!(
                    output.is_empty(),
                    "{transport:?} dispatched an oversized frame"
                );
            }
        }
    }
    assert!(
        accepted.is_empty(),
        "accepted oversized terminated frames: {accepted:?}"
    );
}

#[test]
fn oversized_unterminated_request_frames_are_refused_before_dispatch() {
    let mut accepted = Vec::new();
    for transport in [
        Transport::Direct,
        Transport::EmergencyStop,
        Transport::Lifecycle,
    ] {
        let (result, output) = run(transport, padded_hello(FRAME_LIMIT + 1, false));
        match result {
            Ok(()) => accepted.push(transport),
            Err(error) => {
                assert_eq!(error.kind(), io::ErrorKind::InvalidData);
                assert!(
                    output.is_empty(),
                    "{transport:?} dispatched an oversized frame"
                );
            }
        }
    }
    assert!(
        accepted.is_empty(),
        "accepted oversized unterminated frames: {accepted:?}"
    );
}

struct OversizedStream {
    read: Arc<AtomicUsize>,
}

impl Read for OversizedStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let remaining = FRAME_LIMIT * 2 - self.read.load(Ordering::SeqCst);
        let count = buffer.len().min(remaining);
        buffer[..count].fill(b' ');
        self.read.fetch_add(count, Ordering::SeqCst);
        Ok(count)
    }
}

#[test]
fn request_frame_limit_stops_reading_before_the_whole_oversized_stream() {
    for transport in [
        Transport::Direct,
        Transport::EmergencyStop,
        Transport::Lifecycle,
    ] {
        let read = Arc::new(AtomicUsize::new(0));
        let reader = BufReader::with_capacity(4096, OversizedStream { read: read.clone() });
        let (result, output) = run_reader(transport, reader);
        assert!(
            read.load(Ordering::SeqCst) <= FRAME_LIMIT + 4096,
            "{transport:?} buffered beyond the frame bound"
        );
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert!(output.is_empty());
    }
}

#[test]
fn request_frame_limits_preserve_valid_frames_and_final_eof() {
    for transport in [
        Transport::Direct,
        Transport::EmergencyStop,
        Transport::Lifecycle,
    ] {
        for bytes in [HELLO.len() + 1, FRAME_LIMIT] {
            for newline in [true, false] {
                let (result, output) = run(transport, padded_hello(bytes, newline));
                result.unwrap_or_else(|error| panic!("{transport:?}: {error}"));
                let response: serde_json::Value = serde_json::from_slice(&output).unwrap();
                assert_eq!(response["response"]["type"], "hello");
                assert_eq!(response["requestId"], "frame-probe");
            }
        }
        let (result, output) = run(transport, Vec::new());
        assert!(result.is_ok());
        assert!(output.is_empty());
    }
}

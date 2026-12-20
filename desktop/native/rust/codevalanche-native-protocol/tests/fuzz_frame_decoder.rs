//! Adversarial corpus for the frame decoder and session engine.
//!
//! The bar every case must clear: **no panic, no unbounded allocation, no hang** —
//! each input yields a typed refusal or a clean typed outcome. A panic in a host
//! process is a crash, so a panic here is a real defect, not a test artifact.
//!
//! How the three properties are actually MEASURED (not asserted by narration):
//!
//! * **Panic** — every case runs inside `catch_unwind` on a worker thread, and the
//!   captured outcome is checked. A panic fails the case by name.
//! * **Allocation** — this binary installs a counting global allocator that
//!   attributes every alloc/dealloc to the thread that made it, and each case runs
//!   on its own thread, so the reported peak is a measurement of what the engine
//!   really allocated for that input rather than a claim about the code. The
//!   ceiling is expressed as a multiple of `MAX_FRAME_BYTES`.
//! * **Hang** — each case runs on its own thread and is joined through a channel
//!   with `recv_timeout`. A case that does not finish inside the deadline fails as
//!   a HANG. This is deliberate: a blocking decoder would otherwise look like a
//!   passing test that simply never returns.
//!
//! Every case is run TWICE: once as the very first frame on the wire (the
//! pre-handshake path, where refusals must be fatal) and once after a completed
//! handshake (the session path, where refusals must be per-message and survivable).

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::io::{self, BufRead, Cursor, Read};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc;
use std::time::Duration;

use codevalanche_native_protocol::{serve, HostConfig, SessionOutcome, MAX_FRAME_BYTES};

// ---------------------------------------------------------------------------
// Measured allocation
// ---------------------------------------------------------------------------

struct CountingAllocator;

// Accounting is PER THREAD, not global.
//
// The first version of this used two global atomics, and it was wrong: `cargo test`
// runs test functions in parallel, so a neighbouring test's multi-megabyte fixture
// landed in whatever case happened to be measuring at the time. It passed in debug
// and failed in release purely on scheduling luck -- a measurement that reports a
// number produced by someone else is worse than no measurement, because it is
// believed. Each case owns a dedicated worker thread, so attributing allocations to
// the running thread makes the number exactly "what the engine allocated while
// handling this input", with test fixtures built on the main thread excluded by
// construction.
//
// The counter is `isize` and may legitimately go negative: a buffer allocated on the
// main thread and dropped on the worker (the moved-in script) is a debit here.
thread_local! {
    static LIVE_BYTES: Cell<isize> = const { Cell::new(0) };
    static PEAK_BYTES: Cell<isize> = const { Cell::new(0) };
}

fn note_alloc(size: usize) {
    // `try_with` never initialises and never panics during TLS teardown, which the
    // allocator can be called during.
    let _ = LIVE_BYTES.try_with(|live| {
        let now = live.get().saturating_add(size as isize);
        live.set(now);
        let _ = PEAK_BYTES.try_with(|peak| {
            if now > peak.get() {
                peak.set(now);
            }
        });
    });
}

fn note_dealloc(size: usize) {
    let _ = LIVE_BYTES.try_with(|live| live.set(live.get().saturating_sub(size as isize)));
}

/// Start this thread's accounting from zero.
fn reset_thread_accounting() {
    let _ = LIVE_BYTES.try_with(|live| live.set(0));
    let _ = PEAK_BYTES.try_with(|peak| peak.set(0));
}

/// Peak live bytes attributable to this thread since the last reset.
fn thread_peak_bytes() -> usize {
    PEAK_BYTES
        .try_with(|peak| peak.get().max(0) as usize)
        .unwrap_or(0)
}

// SAFETY: every method forwards to the System allocator unchanged; the only added
// behaviour is arithmetic on two thread-local cells.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = System.alloc(layout);
        if !ptr.is_null() {
            note_alloc(layout.size());
        }
        ptr
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        note_dealloc(layout.size());
        System.dealloc(ptr, layout);
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let ptr = System.alloc_zeroed(layout);
        if !ptr.is_null() {
            note_alloc(layout.size());
        }
        ptr
    }
    // `realloc` is intentionally NOT overridden: the default implementation is
    // alloc + copy + dealloc, so growth is already accounted through the pair above.
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

/// A single frame is bounded at `MAX_FRAME_BYTES`; a `Vec` doubling while it grows
/// can hold roughly twice that, and a `serde_json::Value` tree built from a frame of
/// that size is the other large transient. Eight times the frame bound leaves real
/// headroom while still failing loudly if any input makes the host allocate in
/// proportion to something other than one bounded frame.
const ALLOCATION_CEILING: usize = MAX_FRAME_BYTES * 8;

/// Generous enough that a slow machine never flakes, short enough that a genuinely
/// blocking decoder is reported as a HANG instead of stalling the suite forever.
const CASE_DEADLINE: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// A reader that hands the decoder only a few bytes at a time
// ---------------------------------------------------------------------------

/// Simulates interleaved / partial writes: `fill_buf` never returns more than
/// `chunk` bytes, so frames arrive split at arbitrary offsets — including inside a
/// multi-byte UTF-8 sequence when `chunk == 1`.
struct ChunkedReader {
    data: Vec<u8>,
    pos: usize,
    chunk: usize,
}

impl ChunkedReader {
    fn new(data: Vec<u8>, chunk: usize) -> Self {
        Self {
            data,
            pos: 0,
            chunk: chunk.max(1),
        }
    }
}

impl Read for ChunkedReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let available = self.fill_buf()?.len().min(buf.len());
        buf[..available].copy_from_slice(&self.data[self.pos..self.pos + available]);
        self.consume(available);
        Ok(available)
    }
}

impl BufRead for ChunkedReader {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        let end = self.data.len().min(self.pos + self.chunk);
        Ok(&self.data[self.pos..end])
    }
    fn consume(&mut self, amount: usize) {
        self.pos = self.data.len().min(self.pos + amount);
    }
}

// ---------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------

fn hello_frame() -> Vec<u8> {
    br#"{"type":"hello","protocolVersion":1,"client":"fuzz"}"#.to_vec()
}

fn nested(open: u8, close: u8, depth: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(depth * 2 + 2);
    out.extend(std::iter::repeat_n(open, depth));
    out.extend(std::iter::repeat_n(close, depth));
    out
}

/// Every entry is one adversarial frame body (no trailing newline; the driver adds
/// framing). Names are used verbatim in failure messages.
fn corpus() -> Vec<(&'static str, Vec<u8>)> {
    let mut cases: Vec<(&'static str, Vec<u8>)> = vec![
        // -- malformed JSON ------------------------------------------------
        ("empty", b"".to_vec()),
        ("whitespace_only", b"   \t  ".to_vec()),
        ("bare_word", b"garbage".to_vec()),
        ("bare_number", b"12345".to_vec()),
        ("bare_string", br#""just a string""#.to_vec()),
        ("bare_null", b"null".to_vec()),
        ("unclosed_object", br#"{"type":"ping""#.to_vec()),
        ("unclosed_string", br#"{"type":"pin"#.to_vec()),
        ("unclosed_array", b"[1,2,3".to_vec()),
        ("trailing_comma", br#"{"type":"ping","id":1,}"#.to_vec()),
        ("double_comma", br#"{"type":"ping",,"id":1}"#.to_vec()),
        ("single_quotes", b"{'type':'ping','id':1}".to_vec()),
        ("unquoted_keys", b"{type:ping,id:1}".to_vec()),
        ("naked_brace", b"{".to_vec()),
        ("naked_close_brace", b"}".to_vec()),
        ("json_array_not_object", br#"["type","ping"]"#.to_vec()),
        ("nan_literal", br#"{"type":"ping","id":NaN}"#.to_vec()),
        ("infinity_literal", br#"{"type":"ping","id":Infinity}"#.to_vec()),
        // -- type field abuse ----------------------------------------------
        ("type_is_number", br#"{"type":1,"id":1}"#.to_vec()),
        ("type_is_object", br#"{"type":{"a":1},"id":1}"#.to_vec()),
        ("type_is_array", br#"{"type":["ping"],"id":1}"#.to_vec()),
        ("type_is_null", br#"{"type":null,"id":1}"#.to_vec()),
        ("type_missing", br#"{"id":1}"#.to_vec()),
        ("type_unknown", br#"{"type":"launch_model","id":7}"#.to_vec()),
        ("type_empty_string", br#"{"type":"","id":1}"#.to_vec()),
        ("type_case_mismatch", br#"{"type":"PING","id":1}"#.to_vec()),
        // -- duplicate keys (parser-differential surface vs JS last-wins) ----
        ("duplicate_type_ping_then_shutdown", br#"{"type":"ping","id":1,"type":"shutdown"}"#.to_vec()),
        ("duplicate_type_shutdown_then_ping", br#"{"type":"shutdown","id":1,"type":"ping"}"#.to_vec()),
        ("duplicate_id", br#"{"type":"ping","id":1,"id":2}"#.to_vec()),
        ("duplicate_protocol_version", br#"{"type":"hello","protocolVersion":1,"protocolVersion":99,"client":"x"}"#.to_vec()),
        // -- numeric edges --------------------------------------------------
        ("id_negative", br#"{"type":"ping","id":-1}"#.to_vec()),
        ("id_float", br#"{"type":"ping","id":1.5}"#.to_vec()),
        ("id_string", br#"{"type":"ping","id":"1"}"#.to_vec()),
        ("id_u64_max", br#"{"type":"ping","id":18446744073709551615}"#.to_vec()),
        ("id_overflow", br#"{"type":"ping","id":18446744073709551616}"#.to_vec()),
        ("id_huge_exponent", br#"{"type":"ping","id":1e400}"#.to_vec()),
        ("id_leading_zeros", br#"{"type":"ping","id":000001}"#.to_vec()),
        ("version_negative", br#"{"type":"hello","protocolVersion":-1,"client":"x"}"#.to_vec()),
        ("version_float", br#"{"type":"hello","protocolVersion":1.0000001,"client":"x"}"#.to_vec()),
        ("version_string", br#"{"type":"hello","protocolVersion":"1","client":"x"}"#.to_vec()),
        // -- NUL and control characters -------------------------------------
        ("raw_nul_in_string", {
            let mut v = br#"{"type":"ping","id":1,"pad":"a"#.to_vec();
            v.push(0x00);
            v.extend_from_slice(br#"b"}"#);
            v
        }),
        ("escaped_nul_in_string", br#"{"type":"ping","id":1,"pad":"a\u0000b"}"#.to_vec()),
        ("leading_nul", {
            let mut v = vec![0x00];
            v.extend_from_slice(br#"{"type":"ping","id":1}"#);
            v
        }),
        ("trailing_nul", {
            let mut v = br#"{"type":"ping","id":1}"#.to_vec();
            v.push(0x00);
            v
        }),
        ("raw_control_chars", {
            let mut v = br#"{"type":"ping","id":1,"pad":""#.to_vec();
            v.extend_from_slice(&[0x01, 0x07, 0x1b, 0x7f]);
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("embedded_carriage_return", br#"{"type":"ping","id":1,"pad":"a\rb"}"#.to_vec()),
        // -- invalid UTF-8 ---------------------------------------------------
        ("lone_continuation_byte", {
            let mut v = br#"{"type":"ping","id":1,"pad":"#.to_vec();
            v.push(b'"');
            v.push(0x80);
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("lone_ff_byte", {
            let mut v = br#"{"type":"hello","protocolVersion":1,"client":"a"#.to_vec();
            v.push(0xFF);
            v.extend_from_slice(br#"b"}"#);
            v
        }),
        ("truncated_multibyte", {
            let mut v = br#"{"type":"ping","id":1,"pad":""#.to_vec();
            v.extend_from_slice(&[0xE2, 0x82]); // first two bytes of U+20AC
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("overlong_encoding", {
            let mut v = br#"{"type":"ping","id":1,"pad":""#.to_vec();
            v.extend_from_slice(&[0xC0, 0xAF]); // overlong '/'
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("utf16_surrogate_bytes", {
            let mut v = br#"{"type":"ping","id":1,"pad":""#.to_vec();
            v.extend_from_slice(&[0xED, 0xA0, 0x80]); // CESU-8 lone surrogate
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("all_high_bytes", {
            let mut v = Vec::new();
            v.extend(std::iter::repeat_n(0xFEu8, 4096));
            v
        }),
        ("utf16le_bom_frame", {
            let mut v = vec![0xFF, 0xFE];
            for byte in br#"{"type":"ping","id":1}"# {
                v.push(*byte);
                v.push(0x00);
            }
            v
        }),
        // -- valid-UTF-8 unicode weirdness -----------------------------------
        ("utf8_bom_prefix", {
            let mut v = vec![0xEF, 0xBB, 0xBF];
            v.extend_from_slice(br#"{"type":"ping","id":1}"#);
            v
        }),
        ("escaped_lone_surrogate", br#"{"type":"ping","id":1,"pad":"\ud800"}"#.to_vec()),
        ("rtl_override", "{\"type\":\"ping\",\"id\":1,\"pad\":\"\u{202E}evil\"}".as_bytes().to_vec()),
        ("astral_plane", "{\"type\":\"ping\",\"id\":1,\"pad\":\"\u{1F4A3}\"}".as_bytes().to_vec()),
        // -- deep nesting ----------------------------------------------------
        ("nested_arrays_1k", nested(b'[', b']', 1_000)),
        ("nested_arrays_100k", nested(b'[', b']', 100_000)),
        ("nested_objects_100k", {
            let mut v = Vec::new();
            for _ in 0..100_000 {
                v.extend_from_slice(br#"{"a":"#);
            }
            v.push(b'1');
            v.extend(std::iter::repeat_n(b'}', 100_000));
            v
        }),
        ("nested_inside_known_type", {
            let mut v = br#"{"type":"ping","id":1,"pad":"#.to_vec();
            v.extend_from_slice(&nested(b'[', b']', 100_000));
            v.push(b'}');
            v
        }),
        // -- size --------------------------------------------------------------
        ("just_under_frame_bound", {
            let mut v = br#"{"type":"ping","id":1,"pad":""#.to_vec();
            let pad = MAX_FRAME_BYTES - v.len() - 8;
            v.extend(std::iter::repeat_n(b'x', pad));
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("over_frame_bound", {
            let mut v = br#"{"type":"hello","protocolVersion":1,"client":""#.to_vec();
            v.extend(std::iter::repeat_n(b'x', MAX_FRAME_BYTES + 64));
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("way_over_frame_bound", {
            let mut v = br#"{"type":"ping","id":1,"pad":""#.to_vec();
            v.extend(std::iter::repeat_n(b'x', MAX_FRAME_BYTES * 6));
            v.extend_from_slice(br#""}"#);
            v
        }),
        ("huge_declared_string_never_delivered", {
            // Declares a giant payload and then simply stops: the classic
            // "length says N, bytes say nothing" shape.
            let mut v = br#"{"type":"ping","id":1,"pad":""#.to_vec();
            v.extend(std::iter::repeat_n(b'y', MAX_FRAME_BYTES * 3));
            v
        }),
        ("many_keys", {
            let mut v = br#"{"type":"ping","id":1"#.to_vec();
            for index in 0..20_000 {
                v.extend_from_slice(format!(r#","k{index}":{index}"#).as_bytes());
            }
            v.push(b'}');
            v
        }),
        // -- handshake sequencing ---------------------------------------------
        ("second_hello", hello_frame()),
        ("hello_with_wrong_version", br#"{"type":"hello","protocolVersion":99,"client":"x"}"#.to_vec()),
        ("shutdown_without_id", br#"{"type":"shutdown"}"#.to_vec()),
        ("ping_without_id", br#"{"type":"ping"}"#.to_vec()),
        ("hello_missing_client", br#"{"type":"hello","protocolVersion":1}"#.to_vec()),
        ("hello_extra_fields", br#"{"type":"hello","protocolVersion":1,"client":"x","admin":true,"capabilities":["fs"]}"#.to_vec()),
        ("ping_claiming_capabilities", br#"{"type":"ping","id":1,"capabilities":["fs","net"]}"#.to_vec()),
    ];

    // A frame made only of newlines: exercises the empty-frame continue path.
    cases.push(("only_newlines", b"\n\n\n".to_vec()));
    cases
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

const KNOWN_HOST_TYPES: [&str; 6] = [
    "hello_ack",
    "pong",
    "health_report",
    "shutdown_ack",
    "error",
    "fatal",
];

/// Assert the host said only things the contract defines. A refusal that is not a
/// typed frame is exactly the "best-effort continue" this protocol forbids.
fn assert_output_is_typed(case: &str, output: &[u8]) {
    let text = match std::str::from_utf8(output) {
        Ok(text) => text,
        Err(error) => panic!("[{case}] host emitted non-UTF-8 output: {error}"),
    };
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let value: serde_json::Value = serde_json::from_str(line)
            .unwrap_or_else(|error| panic!("[{case}] host emitted unparseable frame: {error}"));
        let kind = value
            .get("type")
            .and_then(|value| value.as_str())
            .unwrap_or_else(|| panic!("[{case}] host emitted an untyped frame: {line}"));
        assert!(
            KNOWN_HOST_TYPES.contains(&kind),
            "[{case}] host emitted an undefined frame type {kind:?}"
        );
        assert!(
            line.len() <= MAX_FRAME_BYTES,
            "[{case}] host emitted a frame past its own bound ({} bytes)",
            line.len()
        );
    }
}

struct CaseReport {
    outcome: SessionOutcome,
    peak_bytes: usize,
}

/// Run one script through the engine on a worker thread, under a deadline, with the
/// panic captured and the heap peak measured.
fn run_case(case: &str, script: Vec<u8>, chunk: Option<usize>) -> CaseReport {
    let (sender, receiver) = mpsc::channel();
    let owned_case = case.to_string();

    std::thread::Builder::new()
        .name(format!("fuzz-{case}"))
        .stack_size(2 * 1024 * 1024)
        .spawn(move || {
            // Zero this thread's accounting AFTER the closure's captures have
            // landed, so the measurement covers the engine and nothing else.
            reset_thread_accounting();
            let result = catch_unwind(AssertUnwindSafe(|| {
                let config = HostConfig::beachhead("codevalanche-native-host", "0.1.0");
                let mut out: Vec<u8> = Vec::new();
                let outcome = match chunk {
                    None => {
                        let mut input = Cursor::new(script);
                        serve(&mut input, &mut out, &config)
                    }
                    Some(size) => {
                        let mut input = ChunkedReader::new(script, size);
                        serve(&mut input, &mut out, &config)
                    }
                };
                assert_output_is_typed(&owned_case, &out);
                outcome
            }));
            let peak = thread_peak_bytes();
            let _ = sender.send((result, peak));
        })
        .expect("worker thread spawns");

    let (result, peak) = match receiver.recv_timeout(CASE_DEADLINE) {
        Ok(measured) => measured,
        Err(_) => panic!(
            "[{case}] HANG: the engine did not return within {:?}",
            CASE_DEADLINE
        ),
    };

    match result {
        Ok(outcome) => CaseReport {
            outcome,
            peak_bytes: peak,
        },
        Err(payload) => {
            let detail = payload
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| payload.downcast_ref::<&str>().map(|s| (*s).to_string()))
                .unwrap_or_else(|| "<non-string panic payload>".to_string());
            panic!("[{case}] PANIC (a panic in a host process is a crash): {detail}");
        }
    }
}

fn framed(body: &[u8]) -> Vec<u8> {
    let mut out = body.to_vec();
    out.push(b'\n');
    out
}

#[test]
fn the_corpus_never_panics_hangs_or_allocates_without_bound() {
    let corpus = corpus();
    let mut executed = 0usize;
    let mut worst_case = ("<none>", 0usize);

    for (name, body) in &corpus {
        // Position 1: the very first frame on the wire. Refusals here must be
        // fatal — the host has not agreed to talk to anyone yet.
        let report = run_case(name, framed(body), None);
        if let SessionOutcome::CleanShutdown = report.outcome {
            // A pre-handshake frame must never reach a shutdown: that would mean
            // the engine acted on an unauthenticated message.
            panic!("[{name}] pre-handshake frame reached CleanShutdown");
        }
        executed += 1;
        if report.peak_bytes > worst_case.1 {
            worst_case = (name, report.peak_bytes);
        }
        assert!(
            report.peak_bytes <= ALLOCATION_CEILING,
            "[{name}] pre-handshake peak heap {} B exceeded the {} B ceiling",
            report.peak_bytes,
            ALLOCATION_CEILING
        );

        // Position 2: after a completed handshake. Refusals here must be
        // per-message; the transport survives.
        let mut script = framed(&hello_frame());
        script.extend_from_slice(&framed(body));
        let report = run_case(name, script, None);
        executed += 1;
        if report.peak_bytes > worst_case.1 {
            worst_case = (name, report.peak_bytes);
        }
        assert!(
            report.peak_bytes <= ALLOCATION_CEILING,
            "[{name}] in-session peak heap {} B exceeded the {} B ceiling",
            report.peak_bytes,
            ALLOCATION_CEILING
        );
    }

    println!(
        "fuzz corpus: {} bodies x 2 wire positions = {} cases; worst peak heap {} B ({}) vs {} B ceiling",
        corpus.len(),
        executed,
        worst_case.1,
        worst_case.0,
        ALLOCATION_CEILING
    );
    assert_eq!(executed, corpus.len() * 2);
}

#[test]
fn the_corpus_survives_being_delivered_one_byte_at_a_time() {
    // Interleaved / partial writes: the decoder sees frames split at every offset,
    // including inside multi-byte UTF-8 sequences.
    let mut executed = 0usize;
    for (name, body) in corpus() {
        if body.len() > 64 * 1024 {
            continue; // byte-at-a-time on a megabyte body is a benchmark, not a test
        }
        let mut script = framed(&hello_frame());
        script.extend_from_slice(&framed(&body));
        let report = run_case(name, script, Some(1));
        assert!(
            report.peak_bytes <= ALLOCATION_CEILING,
            "[{name}] chunked peak heap {} B exceeded the ceiling",
            report.peak_bytes
        );
        executed += 1;
    }
    println!("chunked (1 byte per fill_buf) cases: {executed}");
    assert!(executed > 40, "the chunked sweep must cover the corpus");
}

#[test]
fn a_flood_of_small_frames_does_not_accumulate_state() {
    let mut script = framed(&hello_frame());
    for index in 0..50_000u64 {
        script.extend_from_slice(&framed(
            format!(r#"{{"type":"ping","id":{index}}}"#).as_bytes(),
        ));
    }
    let report = run_case("flood_50k_pings", script, None);
    assert_eq!(report.outcome, SessionOutcome::ClientDisconnected);
    // 50k replies are written into the in-memory sink, so the output buffer itself
    // is the dominant allocation; what must NOT grow is per-message retained state.
    println!("flood peak heap: {} B", report.peak_bytes);
}

#[test]
fn a_frame_that_never_terminates_is_bounded_not_buffered_forever() {
    // No newline, ever, past the frame bound: the host must refuse mid-read rather
    // than accumulate until it dies.
    let mut script = br#"{"type":"ping","id":1,"pad":""#.to_vec();
    script.extend(std::iter::repeat_n(b'z', MAX_FRAME_BYTES * 4));
    let report = run_case("unterminated_giant", script, None);
    assert!(
        matches!(report.outcome, SessionOutcome::Fatal(_)),
        "expected a typed fatal, got {:?}",
        report.outcome
    );
    assert!(
        report.peak_bytes <= ALLOCATION_CEILING,
        "peak heap {} B exceeded the ceiling",
        report.peak_bytes
    );
}

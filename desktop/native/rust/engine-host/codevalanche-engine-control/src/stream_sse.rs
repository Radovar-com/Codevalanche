//! The ONE byte→text→event contract every Rust streaming bridge in this crate
//! uses (mandate 14.3 / D2).
//!
//! Four loops used to do this inline and each of them did it the same wrong
//! way: `String::from_utf8_lossy` per socket read and an event boundary of
//! `"\n\n"` only. A socket read is neither a UTF-8 character boundary nor an
//! SSE event boundary, so:
//!
//!   * a code point split across two reads became U+FFFD — invalid bytes
//!     turned into apparently valid content, silently;
//!   * a CRLF-framed stream produced ZERO events and accumulated in memory
//!     until EOF, even though CRLF and bare CR are legal line terminators
//!     (<https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream>).
//!
//! `codevalanche-ai-connections/src/compatible_cloud/sse.rs` reads the same format
//! from cloud providers. The corpus in
//! `tests/fixtures/codevalanche-sse-parity-fixtures.json` is read by BOTH, so the
//! two can never drift apart.
//!
//! ## What this contract guarantees
//!
//!   * an incomplete code point stays buffered until the bytes that finish it
//!     arrive; bytes that are not UTF-8 are an EXPLICIT failure, never content;
//!   * an event ends at a blank line, and a line ends at LF, CRLF or CR — a
//!     bare CR at the end of a read is ambiguous and waits for the next byte;
//!   * `text` + `separator` are the received bytes, so a verbatim relay stays
//!     verbatim; `data` is the payload per the grammar;
//!   * one event is BOUNDED, and exceeding the bound fails loudly instead of
//!     truncating the event or growing the buffer;
//!   * the reader owns no socket and no thread, so cancellation is a drop.

/// How much of ONE event may be buffered before the stream is refused.
///
/// The shipped loops had NO bound at all: a CRLF stream accumulated
/// unboundedly (the 1 MiB probe stayed entirely in the buffer). This is a
/// bound where there was none, chosen far above any frame a local engine
/// emits, and it fails LOUDLY — an oversized event is never truncated and the
/// bound is never raised to make a loss disappear.
pub const DEFAULT_SSE_EVENT_BYTE_LIMIT: usize = 8 * 1024 * 1024;

/// Why a stream stopped. Both variants are terminal for the reader: a caller
/// reports them, it never continues past them with partial content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseStreamError {
    /// Bytes that are not UTF-8, or a code point that never completed before
    /// end of stream. NEVER substituted with U+FFFD.
    InvalidUtf8 { byte_offset: usize },
    /// One event exceeded the reader's bound.
    EventTooLarge { limit: usize, observed: usize },
}

impl SseStreamError {
    /// The stable code shared with the TypeScript parser's
    /// `SseStreamParseErrorCode`, so one fixture can assert both.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidUtf8 { .. } => "invalid_utf8",
            Self::EventTooLarge { .. } => "event_too_large",
        }
    }
}

impl std::fmt::Display for SseStreamError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidUtf8 { byte_offset } => write!(
                formatter,
                "{}: stream is not valid UTF-8 at byte {byte_offset}",
                self.code(),
            ),
            Self::EventTooLarge { limit, observed } => write!(
                formatter,
                "{}: one SSE event exceeded the {limit}-byte limit ({observed} bytes buffered)",
                self.code(),
            ),
        }
    }
}

impl std::error::Error for SseStreamError {}

/// One complete SSE event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    /// The event's lines, exactly as received, WITHOUT the blank line that
    /// ended it. This is what a verbatim relay puts back on the wire.
    pub text: String,
    /// The exact terminator bytes that ended the event, so a relay can
    /// reproduce the stream byte for byte instead of normalising it.
    pub separator: String,
    /// The `data` field value: every data line, one leading space removed from
    /// each, joined with LF, per the event-stream grammar.
    pub data: String,
    /// Whether the event carried a `data` field at all. A comment-only block
    /// is not an event; it dispatches nothing.
    pub has_data: bool,
}

impl SseFrame {
    /// The frame as it arrived, terminator included — what the VERBATIM relay
    /// puts back on the wire. Unused inside this binary until the two loops in
    /// `runtime.rs` (lot D1's file) adopt the contract; the patch that switches
    /// them is `_build/mandat-20260913/evidence/d2/runtime-rs-loops.patch`.
    #[allow(dead_code)]
    pub fn to_wire(&self) -> String {
        format!("{}{}", self.text, self.separator)
    }
}

/// What end-of-stream produced.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SseFrameReaderEnd {
    /// Events that could only be decided once the stream ended — a bare CR as
    /// the last byte is ambiguous until then.
    pub frames: Vec<SseFrame>,
    /// Bytes left over with no blank line after them. The event-stream grammar
    /// dispatches on a blank line, so a translating caller DISCARDS this; the
    /// verbatim relay flushes it, which is what it does today.
    pub trailing: String,
}

/// Incremental UTF-8 decoding: a code point split across reads stays buffered
/// until it completes, and bytes that are not UTF-8 stop the stream instead of
/// becoming U+FFFD.
#[derive(Debug, Default)]
pub struct Utf8StreamDecoder {
    /// The 1-3 bytes of a code point whose remaining bytes have not arrived.
    tail: Vec<u8>,
    /// Stream offset of everything already decoded, for the error's position.
    consumed: usize,
}

impl Utf8StreamDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Decode what is complete; hold an incomplete trailing code point.
    pub fn push(&mut self, bytes: &[u8]) -> Result<String, SseStreamError> {
        let mut decoded = String::with_capacity(bytes.len());
        let mut rest = bytes;
        // Finish the code point the previous read cut in half, one byte at a
        // time: that is at most three bytes, and it keeps the common case (an
        // empty tail) a single borrow of the caller's buffer.
        while !self.tail.is_empty() {
            let Some((next, remainder)) = rest.split_first() else {
                return Ok(decoded);
            };
            self.tail.push(*next);
            rest = remainder;
            match std::str::from_utf8(&self.tail) {
                Ok(text) => {
                    decoded.push_str(text);
                    self.consumed += self.tail.len();
                    self.tail.clear();
                }
                Err(error) if error.error_len().is_some() => {
                    self.tail.clear();
                    return Err(SseStreamError::InvalidUtf8 { byte_offset: self.consumed });
                }
                Err(_) if self.tail.len() >= 4 => {
                    self.tail.clear();
                    return Err(SseStreamError::InvalidUtf8 { byte_offset: self.consumed });
                }
                Err(_) => {}
            }
        }
        match std::str::from_utf8(rest) {
            Ok(text) => {
                decoded.push_str(text);
                self.consumed += rest.len();
            }
            Err(error) if error.error_len().is_some() => {
                return Err(SseStreamError::InvalidUtf8 {
                    byte_offset: self.consumed + error.valid_up_to(),
                });
            }
            Err(error) => {
                let (valid, incomplete) = rest.split_at(error.valid_up_to());
                decoded.push_str(std::str::from_utf8(valid).expect("prefix validated above"));
                self.consumed += valid.len();
                self.tail.extend_from_slice(incomplete);
            }
        }
        Ok(decoded)
    }

    /// End of stream. A code point still incomplete here is a broken stream.
    pub fn finish(&mut self) -> Result<String, SseStreamError> {
        if self.tail.is_empty() {
            return Ok(String::new());
        }
        self.tail.clear();
        Err(SseStreamError::InvalidUtf8 { byte_offset: self.consumed })
    }
}

/// Reads a byte stream as SSE events.
#[derive(Debug)]
pub struct SseFrameReader {
    decoder: Utf8StreamDecoder,
    /// The event being assembled, plus anything after it that is not yet a
    /// complete line. Compacted at most once per read.
    pending: String,
    /// Start of the current line, relative to the unfinished event.
    line_start: usize,
    /// End of the last non-blank line's content: where the dispatched event's
    /// terminator begins.
    last_content_end: usize,
    limit: usize,
    /// A failure is terminal. A caller may not resume over a hole.
    failed: Option<SseStreamError>,
}

impl SseFrameReader {
    /// A reader with the default event bound.
    pub fn new() -> Self {
        Self::with_limit(DEFAULT_SSE_EVENT_BYTE_LIMIT)
    }

    /// A reader with an explicit event bound (tests use small ones).
    pub fn with_limit(limit: usize) -> Self {
        Self {
            decoder: Utf8StreamDecoder::new(),
            pending: String::new(),
            line_start: 0,
            last_content_end: 0,
            limit,
            failed: None,
        }
    }

    /// Feed one socket read. Returns every event that is now complete.
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<SseFrame>, SseStreamError> {
        if let Some(failure) = &self.failed {
            return Err(failure.clone());
        }
        let text = match self.decoder.push(bytes) {
            Ok(text) => text,
            Err(failure) => return Err(self.fail(failure)),
        };
        self.scan(text, false)
    }

    /// End of stream: the events a trailing ambiguous CR was hiding, and the
    /// bytes that never got their blank line.
    pub fn finish(&mut self) -> Result<SseFrameReaderEnd, SseStreamError> {
        if let Some(failure) = &self.failed {
            return Err(failure.clone());
        }
        let tail = match self.decoder.finish() {
            Ok(tail) => tail,
            Err(failure) => return Err(self.fail(failure)),
        };
        let frames = self.scan(tail, true)?;
        self.line_start = 0;
        self.last_content_end = 0;
        Ok(SseFrameReaderEnd { frames, trailing: std::mem::take(&mut self.pending) })
    }

    fn scan(&mut self, decoded: String, at_end_of_stream: bool) -> Result<Vec<SseFrame>, SseStreamError> {
        // Only a terminal CR could still become part of a CRLF.
        let mut search_from = self.pending.len() - usize::from(self.pending.ends_with('\r'));
        if self.pending.is_empty() {
            self.pending = decoded;
        } else {
            self.pending.push_str(&decoded);
        }
        let mut consumed = 0;
        let mut frames = Vec::new();
        loop {
            let pending = &self.pending[consumed..];
            let line = next_line(pending.as_bytes(), search_from, at_end_of_stream);
            let Some((content_end, next_start)) = line else { break };
            if content_end != self.line_start {
                // A line with content: remember where its terminator starts.
                self.last_content_end = content_end;
                self.line_start = next_start;
                search_from = next_start;
                continue;
            }
            // A blank line dispatches whatever has accumulated.
            let separator_start = if self.line_start == 0 { 0 } else { self.last_content_end };
            if separator_start > self.limit {
                let failure = SseStreamError::EventTooLarge {
                    limit: self.limit,
                    observed: separator_start,
                };
                return Err(self.fail(failure));
            }
            let text = pending[..separator_start].to_string();
            let separator = pending[separator_start..next_start].to_string();
            consumed += next_start;
            search_from = 0;
            self.line_start = 0;
            self.last_content_end = 0;
            frames.push(build_frame(text, separator));
        }
        if consumed != 0 {
            self.pending.drain(..consumed);
        }
        if self.pending.len() > self.limit {
            let failure = SseStreamError::EventTooLarge {
                limit: self.limit,
                observed: self.pending.len(),
            };
            return Err(self.fail(failure));
        }
        Ok(frames)
    }

    fn fail(&mut self, failure: SseStreamError) -> SseStreamError {
        self.pending.clear();
        self.line_start = 0;
        self.last_content_end = 0;
        self.failed = Some(failure.clone());
        failure
    }
}

impl Default for SseFrameReader {
    fn default() -> Self {
        Self::new()
    }
}

/// The end of the next line at or after `from`: where its content stops and
/// where the following line starts. `None` means "not decidable yet" — either
/// no terminator has arrived, or a bare CR is the last byte and only the next
/// byte (or the end of the stream) says whether it was a CR or half a CRLF.
fn next_line(bytes: &[u8], from: usize, at_end_of_stream: bool) -> Option<(usize, usize)> {
    let index = from
        + bytes[from..]
            .iter()
            .position(|byte| *byte == b'\n' || *byte == b'\r')?;
    if bytes[index] != b'\r' {
        return Some((index, index + 1));
    }
    match bytes.get(index + 1) {
        Some(b'\n') => Some((index, index + 2)),
        Some(_) => Some((index, index + 1)),
        None if at_end_of_stream => Some((index, index + 1)),
        None => None,
    }
}

fn build_frame(text: String, separator: String) -> SseFrame {
    let (data, has_data) = event_data_payload(&text);
    SseFrame { text, separator, data, has_data }
}

/// The `data` payload of one event's lines: a comment (`:` first) is skipped,
/// a field name is everything before the first colon, ONE leading space is
/// removed from the value, and the data lines join with LF.
///
/// Public because it is the ONE payload rule: the two loops in `runtime.rs`
/// (lot D1's file) read it through this function rather than keeping a second
/// copy of the grammar. See the D2 patch file.
pub fn event_data_payload(text: &str) -> (String, bool) {
    let mut data = String::new();
    let mut has_data = false;
    for line in event_lines(text) {
        if line.starts_with(':') {
            continue;
        }
        let (field, value) = match line.find(':') {
            Some(index) => (&line[..index], &line[index + 1..]),
            None => (line, ""),
        };
        if field != "data" {
            continue;
        }
        if has_data {
            data.push('\n');
        }
        data.push_str(value.strip_prefix(' ').unwrap_or(value));
        has_data = true;
    }
    (data, has_data)
}

/// One event's lines, split on LF, CRLF or CR.
fn event_lines(text: &str) -> impl Iterator<Item = &str> {
    let mut start = 0;
    std::iter::from_fn(move || {
        if start == text.len() {
            return None;
        }
        let (end, next) = next_line(text.as_bytes(), start, true).unwrap_or((text.len(), text.len()));
        let line = &text[start..end];
        start = next;
        Some(line)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn a_burst_keeps_the_unfinished_line_and_its_relative_limit() {
        let mut reader = SseFrameReader::with_limit(10);
        assert_eq!(reader.push(b"data:a\n\ndata:b\n\ndata:").unwrap().len(), 2);
        assert!(reader.push(" 🙂".as_bytes()).unwrap().is_empty());
        let frames = reader.push(b"\r\n\r\ndata:c\r").unwrap();
        assert_eq!(frames[0].to_wire(), "data: 🙂\r\n\r\n");
        assert_eq!(reader.push(b"\n\r\n").unwrap()[0].data, "c");
        assert_eq!(
            reader.push(b"data:d\n\ndata:123456\n\n"),
            Err(SseStreamError::EventTooLarge { limit: 10, observed: 11 }),
        );
    }

    /// The corpus the TypeScript reference parser reads too. `include_str!`
    /// fails the BUILD if either side moves it.
    const PARITY_FIXTURES: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../../tests/fixtures/codevalanche-sse-parity-fixtures.json",
    ));

    struct Case {
        name: String,
        input: Vec<u8>,
        fragment_every_position: bool,
        limit: usize,
        frames: Vec<String>,
        trailing: String,
        error: Option<String>,
    }

    fn cases() -> Vec<Case> {
        let document: Value = serde_json::from_str(PARITY_FIXTURES).expect("parity fixtures parse");
        document["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .map(|case| {
                let input = match case.get("inputHex").and_then(Value::as_str) {
                    Some(hex) => (0..hex.len() / 2)
                        .map(|index| {
                            u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16)
                                .expect("hex byte")
                        })
                        .collect(),
                    None => case["input"].as_str().expect("input").as_bytes().to_vec(),
                };
                Case {
                    name: case["name"].as_str().expect("name").to_string(),
                    input,
                    fragment_every_position: case
                        .get("fragmentEveryPosition")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    limit: case
                        .get("maxEventBytes")
                        .and_then(Value::as_u64)
                        .map(|limit| limit as usize)
                        .unwrap_or(DEFAULT_SSE_EVENT_BYTE_LIMIT),
                    frames: case["frames"]
                        .as_array()
                        .expect("frames")
                        .iter()
                        .map(|frame| frame.as_str().expect("frame data").to_string())
                        .collect(),
                    trailing: case["trailingText"].as_str().unwrap_or("").to_string(),
                    error: case["error"].as_str().map(str::to_string),
                }
            })
            .collect()
    }

    /// Drive one case through the reader with a chosen chunking and report what
    /// a caller would actually observe.
    fn run(case: &Case, chunks: &[&[u8]]) -> Result<(Vec<String>, String, String), String> {
        let mut reader = SseFrameReader::with_limit(case.limit);
        let mut data = Vec::new();
        let mut wire = String::new();
        for chunk in chunks {
            match reader.push(chunk) {
                Ok(frames) => {
                    for frame in frames {
                        wire.push_str(&frame.to_wire());
                        if frame.has_data {
                            data.push(frame.data);
                        }
                    }
                }
                Err(error) => return Err(error.code().to_string()),
            }
        }
        match reader.finish() {
            Ok(end) => {
                for frame in end.frames {
                    wire.push_str(&frame.to_wire());
                    if frame.has_data {
                        data.push(frame.data);
                    }
                }
                wire.push_str(&end.trailing);
                Ok((data, end.trailing, wire))
            }
            Err(error) => Err(error.code().to_string()),
        }
    }

    #[test]
    fn parity_corpus_whole_stream() {
        for case in cases() {
            let observed = run(&case, &[&case.input]);
            match (&case.error, observed) {
                (Some(expected), Err(code)) => {
                    assert_eq!(&code, expected, "{}: error code", case.name)
                }
                (Some(expected), Ok((data, _, _))) => {
                    panic!("{}: expected {expected}, got frames {data:?}", case.name)
                }
                (None, Err(code)) => panic!("{}: unexpected {code}", case.name),
                (None, Ok((data, trailing, wire))) => {
                    assert_eq!(data, case.frames, "{}: data payloads", case.name);
                    assert_eq!(trailing, case.trailing, "{}: trailing bytes", case.name);
                    assert_eq!(
                        wire.as_bytes(),
                        case.input.as_slice(),
                        "{}: the relayed bytes must be the received bytes",
                        case.name,
                    );
                }
            }
        }
    }

    #[test]
    fn parity_corpus_fragmented_at_every_byte_position() {
        // Every case is reported, not just the first that breaks: the count per
        // fixture IS the recorded reproduction of 14.3.
        let mut report = Vec::new();
        for case in cases().iter().filter(|case| case.fragment_every_position) {
            let mut corrupted = Vec::new();
            for cut in 1..case.input.len() {
                let chunks: [&[u8]; 2] = [&case.input[..cut], &case.input[cut..]];
                match run(case, &chunks) {
                    Ok((data, trailing, _)) => {
                        if data != case.frames || trailing != case.trailing {
                            corrupted.push((cut, data, trailing));
                        }
                    }
                    Err(code) => corrupted.push((cut, vec![code], String::new())),
                }
            }
            if !corrupted.is_empty() {
                report.push(format!(
                    "  {}: {} of {} split positions changed the stream, first {:?}",
                    case.name,
                    corrupted.len(),
                    case.input.len() - 1,
                    corrupted.first(),
                ));
            }
        }
        assert!(report.is_empty(), "fragmentation changed the stream:\n{}", report.join("\n"));
    }

    #[test]
    fn parity_corpus_one_byte_at_a_time() {
        for case in cases().iter().filter(|case| case.error.is_none()) {
            let chunks: Vec<&[u8]> = case.input.chunks(1).collect();
            let (data, trailing, _) = run(case, &chunks)
                .unwrap_or_else(|code| panic!("{}: unexpected {code}", case.name));
            assert_eq!(data, case.frames, "{}: byte-at-a-time data", case.name);
            assert_eq!(trailing, case.trailing, "{}: byte-at-a-time trailing", case.name);
        }
    }

    #[test]
    fn an_oversized_event_is_refused_before_it_is_buffered() {
        // The bound applies to what is ACCUMULATING, not only to a completed
        // event: an unterminated stream may not grow past it either.
        let mut reader = SseFrameReader::with_limit(32);
        let mut error = None;
        for _ in 0..8 {
            if let Err(failure) = reader.push(b"data: aaaaaaaaaa") {
                error = Some(failure);
                break;
            }
        }
        assert_eq!(
            error.as_ref().map(SseStreamError::code),
            Some("event_too_large"),
            "an unterminated event may not accumulate without bound",
        );
    }

    #[test]
    fn an_incomplete_code_point_survives_the_read_boundary() {
        let mut decoder = Utf8StreamDecoder::new();
        let bytes = "Știință 🧠 €".as_bytes();
        for cut in 1..bytes.len() {
            let mut decoder = Utf8StreamDecoder::new();
            let mut text = decoder.push(&bytes[..cut]).expect("first read decodes");
            text.push_str(&decoder.push(&bytes[cut..]).expect("second read decodes"));
            text.push_str(&decoder.finish().expect("stream ends clean"));
            assert_eq!(text, "Știință 🧠 €", "split at byte {cut}");
        }
        assert_eq!(decoder.push(b"ok").expect("ascii"), "ok");
    }

    #[test]
    fn invalid_bytes_never_become_content() {
        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(
            decoder.push(&[0x61, 0xff, 0x62]).map_err(|error| error.code().to_string()),
            Err("invalid_utf8".to_string()),
        );
        let mut truncated = Utf8StreamDecoder::new();
        assert_eq!(truncated.push(&[0xc8]).expect("held"), "");
        assert_eq!(
            truncated.finish().map_err(|error| error.code().to_string()),
            Err("invalid_utf8".to_string()),
            "a code point that never completes is a broken stream",
        );
    }

    #[test]
    fn a_reader_dropped_mid_event_carries_nothing_forward() {
        // Cancellation: the reader owns no thread and no socket, so dropping it
        // mid-event is the whole cleanup. A fresh reader starts empty.
        let mut reader = SseFrameReader::new();
        assert!(reader.push(b"data: half").expect("buffered").is_empty());
        drop(reader);
        let mut next = SseFrameReader::new();
        let frames = next.push(b"data: whole\n\n").expect("frames");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].data, "whole");
    }
}

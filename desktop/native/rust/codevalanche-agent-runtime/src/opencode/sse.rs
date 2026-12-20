//! `IncrementalSseParser` (`lib/ai/providers/sseStream.ts`): the event-stream
//! field rules, UTF-8 code points split across chunks, the `data: [DONE]` item
//! and the per-event size limit. Sizes are UTF-16 code units, as Node counts them.

pub const EVENT_CHARACTER_LIMIT: usize = 1_048_576;

#[derive(Clone, Debug, PartialEq)]
pub enum Item {
    Event { data: String },
    Done,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ParseError {
    EventTooLarge,
    InvalidUtf8,
}

pub struct Parser {
    max: usize,
    bytes: Vec<u8>,
    first: bool,
    line_buffer: String,
    pending_units: usize,
    pending_cr: bool,
    data: String,
    count: usize,
    saw_data: bool,
    done: bool,
    finished: bool,
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

impl Parser {
    pub fn new(max: usize) -> Self {
        Self { max, bytes: Vec::new(), first: true, line_buffer: String::new(), pending_units: 0, pending_cr: false, data: String::new(), count: 0, saw_data: false, done: false, finished: false }
    }

    /// `TextDecoder("utf-8", { fatal: true }).decode(chunk, { stream })`.
    fn decode(&mut self, chunk: &[u8], stream: bool) -> Result<String, ParseError> {
        self.bytes.extend_from_slice(chunk);
        let mut text = String::new();
        let mut cut = 0;
        loop {
            match std::str::from_utf8(&self.bytes[cut..]) {
                Ok(valid) => {
                    text.push_str(valid);
                    cut = self.bytes.len();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    text.push_str(std::str::from_utf8(&self.bytes[cut..cut + valid]).unwrap());
                    cut += valid;
                    if error.error_len().is_none() && stream {
                        break; // an incomplete sequence waits for the next chunk
                    }
                    return Err(ParseError::InvalidUtf8);
                }
            }
        }
        self.bytes.drain(..cut);
        if self.first && (!text.is_empty() || !stream) {
            self.first = false;
            if let Some(rest) = text.strip_prefix('\u{feff}') {
                text = rest.to_string();
            }
        }
        Ok(text)
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Item>, ParseError> {
        if self.done || chunk.is_empty() {
            return Ok(Vec::new());
        }
        let text = self.decode(chunk, true)?;
        let items = self.consume(&text, false)?;
        if self.done {
            self.bytes = Vec::new();
            self.line_buffer = String::new();
        }
        Ok(items)
    }

    pub fn finish(&mut self, flush_pending: bool) -> Result<Vec<Item>, ParseError> {
        self.finished = true;
        if self.done {
            return Ok(Vec::new());
        }
        let text = self.decode(&[], false)?;
        let mut items = self.consume(&text, true)?;
        self.pending_units = 0;
        if !flush_pending || self.done {
            self.reset();
            self.line_buffer.clear();
            return Ok(items);
        }
        if !self.line_buffer.is_empty() {
            let line = std::mem::take(&mut self.line_buffer);
            self.line(&line, &mut items)?;
        }
        self.dispatch(&mut items);
        Ok(items)
    }

    fn consume(&mut self, mut text: &str, final_: bool) -> Result<Vec<Item>, ParseError> {
        let mut items = Vec::new();
        // Keep a trailing CR undecided until the next code point, even when
        // UTF-8 decoding needs several socket reads before producing one.
        if self.pending_cr && (final_ || !text.is_empty()) {
            self.pending_cr = false;
            text = text.strip_prefix('\n').unwrap_or(text);
            self.complete_line("", &mut items)?;
        }
        while !text.is_empty() && !self.done {
            let Some(at) = text.find(['\n', '\r']) else {
                self.append_partial(text)?;
                break;
            };
            let (line, ending) = text.split_at(at);
            if ending == "\r" && !final_ {
                self.append_partial(line)?;
                if self.pending_units != 0 {
                    self.assert_limit(self.count + self.pending_units + 1)?;
                }
                self.pending_cr = true;
                break;
            }
            text = ending.strip_prefix("\r\n").unwrap_or(&ending[1..]);
            self.complete_line(line, &mut items)?;
        }
        Ok(items)
    }

    fn append_partial(&mut self, part: &str) -> Result<(), ParseError> {
        // Count only new code units. A long fragmented line used to be
        // rescanned and copied in its entirety on every push.
        let units = self.pending_units + utf16_len(part);
        self.assert_limit(self.count + units)?;
        self.pending_units = units;
        self.line_buffer.push_str(part);
        Ok(())
    }

    fn complete_line(&mut self, last: &str, items: &mut Vec<Item>) -> Result<(), ParseError> {
        if self.line_buffer.is_empty() {
            return self.line(last, items);
        }
        self.append_partial(last)?;
        self.pending_units = 0;
        let line = std::mem::take(&mut self.line_buffer);
        self.line(&line, items)
    }

    fn line(&mut self, line: &str, items: &mut Vec<Item>) -> Result<(), ParseError> {
        if self.done {
            return Ok(());
        }
        if line.is_empty() {
            self.dispatch(items);
            return Ok(());
        }
        let size = utf16_len(line) + 1;
        self.assert_limit(self.count + size)?;
        self.count += size;
        if line.starts_with(':') {
            return Ok(());
        }
        let (field, value) = match line.find(':') {
            Some(i) => (&line[..i], &line[i + 1..]),
            None => (line, ""),
        };
        let value = value.strip_prefix(' ').unwrap_or(value);
        if field == "data" {
            if self.saw_data {
                self.data.push('\n');
            }
            self.saw_data = true;
            self.data.push_str(value);
        }
        Ok(())
    }

    fn dispatch(&mut self, items: &mut Vec<Item>) {
        if self.saw_data {
            let data = std::mem::take(&mut self.data);
            if data == "[DONE]" {
                items.push(Item::Done);
                self.done = true;
            } else {
                items.push(Item::Event { data });
            }
        }
        self.reset();
    }

    fn reset(&mut self) {
        self.data.clear();
        self.count = 0;
        self.saw_data = false;
    }

    fn assert_limit(&self, count: usize) -> Result<(), ParseError> {
        if count <= self.max {
            Ok(())
        } else {
            Err(ParseError::EventTooLarge)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn crlf_comments_and_split_code_points() {
        let mut p = Parser::new(EVENT_CHARACTER_LIMIT);
        assert_eq!(p.push(b": ping\r\n\r\ndata: a\xc3").unwrap(), vec![]);
        assert_eq!(p.push(b"\xa9\r\n\r\n").unwrap(), vec![Item::Event { data: "a\u{e9}".into() }]);
        assert_eq!(p.push(b"data: [DONE]\n\ndata: x\n\n").unwrap(), vec![Item::Done]);
        assert_eq!(p.push(b"data: y\n\n").unwrap(), vec![]);
    }
    #[test]
    fn limits_and_invalid_utf8() {
        let mut p = Parser::new(8);
        assert_eq!(p.push(b"data: 123456789\n"), Err(ParseError::EventTooLarge));
        let mut p = Parser::new(100);
        assert_eq!(p.push(b"data: \xff\n"), Err(ParseError::InvalidUtf8));
    }
}

#[cfg(test)]
mod pressure_tests {
    use super::*;

    #[test]
    fn sse_pressure_discards_the_suffix_after_done() {
        let mut parser = Parser::new(EVENT_CHARACTER_LIMIT);
        let mut burst = b"data: [DONE]\n\n".to_vec();
        burst.resize(1024 * 1024, b'q');
        assert_eq!(parser.push(&burst).unwrap(), [Item::Done]);
        eprintln!("retained decoded={} raw={}", parser.line_buffer.capacity(), parser.bytes.capacity());
        assert!(parser.line_buffer.capacity() + parser.bytes.capacity() <= 65536);
    }

    #[test]
    fn sse_pressure_assembles_fragmented_input_at_the_utf16_limit() {
        let body = "🌙".repeat(65536);
        let frame = format!("data: {body}\r\n\r\ndata: [DONE]\n\n");
        let started = std::time::Instant::now();
        for size in [257, 1024, 8192] {
            let mut parser = Parser::new(65536 * 2 + 7);
            let mut received = Vec::new();
            for chunk in frame.as_bytes().chunks(size) {
                received.extend(parser.push(chunk).unwrap());
            }
            assert_eq!(received, [Item::Event { data: body.clone() }, Item::Done]);
        }
        eprintln!("3 x 256 KiB fragmented SSE={:?}", started.elapsed());
    }
}

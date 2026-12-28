//! `IncrementalSseParser` (`lib/ai/providers/sseStream.ts`): the event-stream
//! field rules with the provider convention `data: [DONE]` as a terminal item.
//! Only `data` fields reach a reader (and `event`, for a parser made with
//! [`Parser::with_names`]); `id` and `retry` change nothing it sees, so they are not kept.
pub const EVENT_CHARACTER_LIMIT: usize = 1_048_576;

#[derive(Debug, PartialEq, Eq)]
pub enum Item {
    Event(String),
    /// A parser made with [`Parser::with_names`]: the data and the event name (empty when none was given).
    Named { event: String, data: String },
    Done,
}
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    InvalidUtf8,
    EventTooLarge,
}

pub struct Parser {
    undecoded: Vec<u8>,
    started: bool,
    line_buffer: String,
    data_lines: Vec<String>,
    saw_data: bool,
    event_characters: usize,
    done: bool,
    names: bool,
    event_name: String,
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

impl Parser {
    pub fn new() -> Self {
        Self { undecoded: Vec::new(), started: false, line_buffer: String::new(), data_lines: Vec::new(), saw_data: false, event_characters: 0, done: false, names: false, event_name: String::new() }
    }
    /// A parser whose events carry their `event` field (a reader that routes by it).
    pub fn with_names() -> Self {
        Self { names: true, ..Self::new() }
    }
    pub fn is_done(&self) -> bool {
        self.done
    }

    /// `TextDecoder("utf-8", { fatal: true }).decode(chunk, { stream })`: the
    /// first character's byte-order mark is dropped; a split code point waits.
    fn decode(&mut self, chunk: &[u8], last: bool) -> Result<String, Error> {
        self.undecoded.extend_from_slice(chunk);
        let valid = match std::str::from_utf8(&self.undecoded) {
            Ok(all) => all.len(),
            Err(error) if error.error_len().is_none() && !last => error.valid_up_to(),
            Err(_) => return Err(Error::InvalidUtf8),
        };
        let text = std::str::from_utf8(&self.undecoded[..valid]).expect("validated prefix").to_owned();
        self.undecoded.drain(..valid);
        if text.is_empty() {
            return Ok(text);
        }
        if !self.started {
            self.started = true;
            return Ok(text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned());
        }
        Ok(text)
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Item>, Error> {
        if self.done || chunk.is_empty() {
            return Ok(Vec::new());
        }
        let text = self.decode(chunk, false)?;
        self.consume(&text, false)
    }

    /// `finish({ flushPendingEvent: true })`.
    pub fn finish(&mut self) -> Result<Vec<Item>, Error> {
        if self.done {
            return Ok(Vec::new());
        }
        let text = self.decode(&[], true)?;
        let mut items = self.consume(&text, true)?;
        if self.done {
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

    fn consume(&mut self, text: &str, last: bool) -> Result<Vec<Item>, Error> {
        self.line_buffer.push_str(text);
        let mut items = Vec::new();
        let mut cursor = 0;
        let buffer = std::mem::take(&mut self.line_buffer);
        let bytes = buffer.as_bytes();
        while cursor < buffer.len() && !self.done {
            let Some(offset) = bytes[cursor..].iter().position(|b| *b == b'\n' || *b == b'\r') else { break };
            let end = cursor + offset;
            let terminator = bytes[end];
            if terminator == b'\r' && end == buffer.len() - 1 && !last {
                break;
            }
            self.line(&buffer[cursor..end], &mut items)?;
            cursor = end + if terminator == b'\r' && bytes.get(end + 1) == Some(&b'\n') { 2 } else { 1 };
        }
        self.line_buffer = buffer[cursor..].to_owned();
        if !self.done {
            // A lone CR is a blank-line separator awaiting its optional LF.
            let pending = if self.line_buffer == "\r" { 0 } else { units(&self.line_buffer) };
            self.within_limit(self.event_characters + pending)?;
        }
        Ok(items)
    }

    fn line(&mut self, line: &str, items: &mut Vec<Item>) -> Result<(), Error> {
        if self.done {
            return Ok(());
        }
        if line.is_empty() {
            self.dispatch(items);
            return Ok(());
        }
        let size = units(line) + 1;
        self.within_limit(self.event_characters + size)?;
        self.event_characters += size;
        if line.starts_with(':') {
            return Ok(());
        }
        let (field, value) = match line.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (line, ""),
        };
        if field == "data" {
            self.saw_data = true;
            self.data_lines.push(value.to_owned());
        } else if field == "event" && self.names {
            self.event_name = value.to_owned();
        }
        Ok(())
    }

    fn dispatch(&mut self, items: &mut Vec<Item>) {
        if self.saw_data {
            let data = self.data_lines.join("\n");
            if data == "[DONE]" {
                items.push(Item::Done);
                self.done = true;
            } else if self.names {
                items.push(Item::Named { event: std::mem::take(&mut self.event_name), data });
            } else {
                items.push(Item::Event(data));
            }
        }
        self.reset();
    }

    fn reset(&mut self) {
        self.data_lines.clear();
        self.event_name.clear();
        self.event_characters = 0;
        self.saw_data = false;
    }

    fn within_limit(&self, characters: usize) -> Result<(), Error> {
        if characters <= EVENT_CHARACTER_LIMIT {
            Ok(())
        } else {
            Err(Error::EventTooLarge)
        }
    }
}

impl Default for Parser {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
#[path = "sse_tests.rs"]
mod tests;

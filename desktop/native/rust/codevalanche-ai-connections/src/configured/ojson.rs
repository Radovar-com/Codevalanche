//! `JSON.parse` with the property order JavaScript gives an object, and the
//! writer for answers whose key order Node's `JSON.stringify` decides.
//!
//! The shared `Value` keeps its keys sorted, so a route whose first failing
//! check depends on the order a request listed its keys (or whose answer lists
//! keys in the order its code built them) cannot use it.
use std::fmt::Write;

#[derive(Clone, Debug, PartialEq)]
pub enum J {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<J>),
    Obj(Vec<(String, J)>),
}

/// Nesting beyond this is refused as unparsable; no accepted shape is this deep.
const MAX_DEPTH: usize = 600;

impl J {
    pub fn get(&self, key: &str) -> Option<&J> {
        match self {
            J::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            J::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn is_null(&self) -> bool {
        matches!(self, J::Null)
    }
    /// `Object.keys` / `Object.entries` order: array-index keys ascending, then
    /// the rest in insertion order.
    pub fn entries(&self) -> Vec<(&str, &J)> {
        let J::Obj(entries) = self else { return Vec::new() };
        let mut indexed: Vec<(u32, &str, &J)> = Vec::new();
        let mut named: Vec<(&str, &J)> = Vec::new();
        for (key, value) in entries {
            match array_index(key) {
                Some(index) => indexed.push((index, key, value)),
                None => named.push((key, value)),
            }
        }
        indexed.sort_by_key(|(index, _, _)| *index);
        indexed
            .into_iter()
            .map(|(_, k, v)| (k, v))
            .chain(named)
            .collect()
    }
}

fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>().ok().filter(|n| *n < u32::MAX as u64).map(|n| n as u32)
}

/// What `await request.json()` does with the body bytes: lossy UTF-8, one BOM
/// stripped, then `JSON.parse`. `None` is a SyntaxError.
pub fn parse_request_body(bytes: &[u8]) -> Option<J> {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    parse(text)
}

/// [`parse_request_body`] for a document whose free text must survive a round
/// trip: see [`parse_wtf`].
pub fn parse_request_body_wtf(bytes: &[u8]) -> Option<J> {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    parse_wtf(text)
}

pub fn parse(text: &str) -> Option<J> {
    parse_with(text, false)
}

/// A JavaScript string may hold a lone surrogate (`"\ud800"`), which a Rust
/// string cannot. Here one becomes the private-use character U+100000 + (unit -
/// 0xD800), which [`write_string_wtf`] writes back as the escape `JSON.stringify`
/// writes. It still counts as one character, and is not whitespace.
pub fn parse_wtf(text: &str) -> Option<J> {
    parse_with(text, true)
}

fn parse_with(text: &str, wtf: bool) -> Option<J> {
    let mut parser = Parser { bytes: text.as_bytes(), text, at: 0, wtf };
    parser.skip();
    let value = parser.value(0)?;
    parser.skip();
    (parser.at == parser.bytes.len()).then_some(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    text: &'a str,
    at: usize,
    wtf: bool,
}
fn lone(wtf: bool, unit: u16) -> char {
    if wtf {
        char::from_u32(0x10_0000 + (u32::from(unit) - 0xd800)).unwrap_or('\u{fffd}')
    } else {
        '\u{fffd}'
    }
}
impl Parser<'_> {
    fn skip(&mut self) {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }
    fn eat(&mut self, byte: u8) -> bool {
        if self.bytes.get(self.at) == Some(&byte) {
            self.at += 1;
            true
        } else {
            false
        }
    }
    fn literal(&mut self, word: &str, value: J) -> Option<J> {
        if self.text[self.at..].starts_with(word) {
            self.at += word.len();
            Some(value)
        } else {
            None
        }
    }
    fn value(&mut self, depth: usize) -> Option<J> {
        if depth > MAX_DEPTH {
            return None;
        }
        match *self.bytes.get(self.at)? {
            b'{' => {
                self.at += 1;
                let mut entries: Vec<(String, J)> = Vec::new();
                self.skip();
                if self.eat(b'}') {
                    return Some(J::Obj(entries));
                }
                loop {
                    self.skip();
                    let key = self.string()?;
                    self.skip();
                    if !self.eat(b':') {
                        return None;
                    }
                    self.skip();
                    let value = self.value(depth + 1)?;
                    match entries.iter_mut().find(|(k, _)| *k == key) {
                        Some(slot) => slot.1 = value,
                        None => entries.push((key, value)),
                    }
                    self.skip();
                    if self.eat(b',') {
                        continue;
                    }
                    return self.eat(b'}').then_some(J::Obj(entries));
                }
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                self.skip();
                if self.eat(b']') {
                    return Some(J::Arr(items));
                }
                loop {
                    self.skip();
                    items.push(self.value(depth + 1)?);
                    self.skip();
                    if self.eat(b',') {
                        continue;
                    }
                    return self.eat(b']').then_some(J::Arr(items));
                }
            }
            b'"' => self.string().map(J::Str),
            b't' => self.literal("true", J::Bool(true)),
            b'f' => self.literal("false", J::Bool(false)),
            b'n' => self.literal("null", J::Null),
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }
    fn number(&mut self) -> Option<J> {
        let start = self.at;
        self.eat(b'-');
        match self.bytes.get(self.at)? {
            b'0' => self.at += 1,
            b'1'..=b'9' => {
                while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
                    self.at += 1;
                }
            }
            _ => return None,
        }
        if self.eat(b'.') {
            let digits = self.at;
            while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
                self.at += 1;
            }
            if digits == self.at {
                return None;
            }
        }
        if matches!(self.bytes.get(self.at), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.bytes.get(self.at), Some(b'+' | b'-')) {
                self.at += 1;
            }
            let digits = self.at;
            while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
                self.at += 1;
            }
            if digits == self.at {
                return None;
            }
        }
        // Rust and ECMAScript round the same decimal to the same double; a
        // magnitude beyond the range is Infinity in both.
        self.text[start..self.at].parse::<f64>().ok().map(J::Num)
    }
    fn hex4(&mut self) -> Option<u16> {
        let digits = self.text.get(self.at..self.at + 4)?;
        if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.at += 4;
        u16::from_str_radix(digits, 16).ok()
    }
    /// A string literal. A lone surrogate escape is legal JSON text and a legal
    /// JS string; it becomes U+FFFD here, which every check below treats as the
    /// one non-ASCII code point it is.
    fn string(&mut self) -> Option<String> {
        if !self.eat(b'"') {
            return None;
        }
        let mut out = String::new();
        loop {
            let byte = *self.bytes.get(self.at)?;
            match byte {
                b'"' => {
                    self.at += 1;
                    return Some(out);
                }
                0..=0x1f => return None,
                b'\\' => {
                    self.at += 1;
                    let escape = *self.bytes.get(self.at)?;
                    self.at += 1;
                    match escape {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let unit = self.hex4()?;
                            if (0xd800..0xdc00).contains(&unit) {
                                let paired = self.text[self.at..].starts_with("\\u")
                                    && self.text.get(self.at + 2..self.at + 6).is_some_and(|d| {
                                        u16::from_str_radix(d, 16)
                                            .is_ok_and(|low| (0xdc00..0xe000).contains(&low))
                                    });
                                if paired {
                                    self.at += 2;
                                    let low = self.hex4()?;
                                    let code = 0x10000 + (((unit as u32) - 0xd800) << 10) + (low as u32 - 0xdc00);
                                    out.push(char::from_u32(code)?);
                                } else {
                                    out.push(lone(self.wtf, unit));
                                }
                            } else if (0xdc00..0xe000).contains(&unit) {
                                out.push(lone(self.wtf, unit));
                            } else {
                                out.push(char::from_u32(unit as u32)?);
                            }
                        }
                        _ => return None,
                    }
                }
                _ => {
                    let rest = &self.text[self.at..];
                    let ch = rest.chars().next()?;
                    out.push(ch);
                    self.at += ch.len_utf8();
                }
            }
        }
    }
}

/// An answer object: keys in the order the code that built it listed them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ob(pub Vec<(&'static str, W)>);
#[derive(Clone, Debug, PartialEq)]
pub enum W {
    Null,
    Bool(bool),
    U(u64),
    S(String),
    Ob(Ob),
}
impl Ob {
    pub fn new() -> Self {
        Self(Vec::new())
    }
    pub fn with(mut self, key: &'static str, value: W) -> Self {
        self.0.push((key, value));
        self
    }
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }
    fn write(&self, out: &mut String) {
        out.push('{');
        for (index, (key, value)) in self.0.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            write_string(out, key);
            out.push(':');
            match value {
                W::Null => out.push_str("null"),
                W::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
                W::U(n) => {
                    let _ = write!(out, "{n}");
                }
                W::S(s) => write_string(out, s),
                W::Ob(o) => o.write(out),
            }
        }
        out.push('}');
    }
}
impl From<&str> for W {
    fn from(value: &str) -> Self {
        W::S(value.to_owned())
    }
}
impl From<Option<&str>> for W {
    fn from(value: Option<&str>) -> Self {
        value.map_or(W::Null, |s| W::S(s.to_owned()))
    }
}

/// `JSON.stringify` of a string: the same escapes serde_json writes.
pub fn write_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// [`write_string`] for text read with [`parse_wtf`].
pub fn write_string_wtf(out: &mut String, value: &str) {
    let mut plain = String::new();
    let flush = |plain: &mut String, out: &mut String| {
        if !plain.is_empty() {
            let mut quoted = String::new();
            write_string(&mut quoted, plain);
            out.push_str(&quoted[1..quoted.len() - 1]);
            plain.clear();
        }
    };
    out.push('"');
    for ch in value.chars() {
        let cp = ch as u32;
        if (0x10_0000..0x10_0800).contains(&cp) {
            flush(&mut plain, out);
            let _ = write!(out, "\\u{:04x}", cp - 0x10_0000 + 0xd800);
        } else {
            plain.push(ch);
        }
    }
    flush(&mut plain, out);
    out.push('"');
}

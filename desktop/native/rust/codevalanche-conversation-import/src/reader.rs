use crate::{json_value, normalize::normalize_lossless, types::ExternalConversation, JsString};
#[cfg(not(windows))]
use std::fs::Metadata;
use std::{
    collections::VecDeque,
    fmt,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
pub const CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES: u64 = 536_870_888;
#[derive(Debug)]
pub struct ImportReadError(pub String);
impl fmt::Display for ImportReadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}
impl std::error::Error for ImportReadError {}
impl From<std::io::Error> for ImportReadError {
    fn from(value: std::io::Error) -> Self {
        Self(value.to_string())
    }
}

/// This is a staging boundary: no caller can obtain any row until the entire
/// document (and, for ZIP, the declared size/end of stream) has been validated.
pub fn read_json<R: Read>(
    reader: R,
    mtime_ms: f64,
) -> Result<Vec<ExternalConversation>, ImportReadError> {
    read_json_counted(reader, mtime_ms).map(|(rows, _)| rows)
}

/// Like `read_json`, plus how many conversation records were left out (unreadable, or with nothing to show).
pub fn read_json_counted<R: Read>(
    mut reader: R,
    mtime_ms: f64,
) -> Result<(Vec<ExternalConversation>, usize), ImportReadError> {
    let mut parser = Parser::new(mtime_ms);
    let mut chunk = [0u8; 65_536];
    let mut pending = Vec::with_capacity(chunk.len() + 4);
    let mut total = 0u64;
    loop {
        let count = reader.read(&mut chunk)?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES {
            return Err(ImportReadError(format!("conversations.json exceeded the {CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES}-byte import cap while streaming")));
        }
        pending.extend_from_slice(&chunk[..count]);
        let mut consumed = 0;
        while consumed < pending.len() {
            match std::str::from_utf8(&pending[consumed..]) {
                Ok(valid) => {
                    parser.write(valid);
                    consumed = pending.len();
                }
                Err(error) => {
                    let valid_end = consumed + error.valid_up_to();
                    parser.write(
                        std::str::from_utf8(&pending[consumed..valid_end])
                            .expect("valid UTF8 prefix"),
                    );
                    consumed = valid_end;
                    match error.error_len() {
                        Some(length) => {
                            parser.write("\u{fffd}");
                            consumed += length;
                        }
                        None => break,
                    }
                }
            }
        }
        pending.drain(..consumed);
    }
    if !pending.is_empty() {
        parser.write(&String::from_utf8_lossy(&pending));
    }
    parser.finish()
}

pub fn resolve_regular_file(path: impl AsRef<Path>) -> Result<PathBuf, ImportReadError> {
    let path = path.as_ref();
    let snapshot = capture_file_snapshot(path)?;
    let real = fs::canonicalize(path)?;
    validate_file_snapshot(&snapshot, &real)?;
    Ok(real)
}
struct FileSnapshot {
    #[cfg(not(windows))]
    requested_path: PathBuf,
    #[cfg(not(windows))]
    metadata: Metadata,
    #[cfg(windows)]
    identity: (u32, u32, u32, bool),
}
fn capture_file_snapshot(path: &Path) -> Result<FileSnapshot, ImportReadError> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| ImportReadError("Export file not found.".into()))?;
    if metadata.file_type().is_symlink() {
        return Err(ImportReadError(
            "The export file is a link; choose the downloaded file itself.".into(),
        ));
    }
    if !metadata.is_file() {
        return Err(ImportReadError("Export file not found.".into()));
    }
    Ok(FileSnapshot {
        #[cfg(not(windows))]
        requested_path: path.to_owned(),
        #[cfg(not(windows))]
        metadata,
        #[cfg(windows)]
        identity: file_identity(path)?,
    })
}
fn validate_file_snapshot(snapshot: &FileSnapshot, real: &Path) -> Result<(), ImportReadError> {
    let resolved = fs::symlink_metadata(real)?;
    if resolved.file_type().is_symlink() || !resolved.is_file() {
        return Err(ImportReadError(
            "The export file changed while it was being opened.".into(),
        ));
    }
    #[cfg(windows)]
    let unchanged = !snapshot.identity.3 && snapshot.identity == file_identity(real)?;
    #[cfg(not(windows))]
    let unchanged = same_file(
        &snapshot.metadata,
        &resolved,
        &snapshot.requested_path,
        real,
    )?;
    if !unchanged {
        return Err(ImportReadError(
            "The export file changed while it was being opened.".into(),
        ));
    }
    Ok(())
}
#[cfg(test)]
#[path = "../../../../../tests/chat/fn4a-import-reader-file-identity.rs"]
mod file_identity_tests;
#[cfg(unix)]
fn same_file(
    left: &Metadata,
    right: &Metadata,
    _left_path: &Path,
    _right_path: &Path,
) -> std::io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    Ok(left.dev() == right.dev() && left.ino() == right.ino())
}
#[cfg(windows)]
fn file_identity(path: &Path) -> std::io::Result<(u32, u32, u32, bool)> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    #[repr(C)]
    #[derive(Default)]
    struct Information {
        attributes: u32,
        creation: [u32; 2],
        access: [u32; 2],
        write: [u32; 2],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            handle: *mut std::ffi::c_void,
            information: *mut Information,
        ) -> i32;
    }
    // OPEN_REPARSE_POINT observes the named final component, never its target.
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(path)?;
    let mut information = Information::default();
    // SAFETY: the live File owns a valid handle and Information has Win32's
    // BY_HANDLE_FILE_INFORMATION layout; the call writes exactly that record.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((
        information.volume,
        information.index_high,
        information.index_low,
        information.attributes & 0x400 != 0,
    ))
}
#[cfg(not(any(unix, windows)))]
fn same_file(
    left: &Metadata,
    right: &Metadata,
    _left_path: &Path,
    _right_path: &Path,
) -> std::io::Result<bool> {
    Ok(left.len() == right.len() && left.modified().ok() == right.modified().ok())
}

pub fn read_export(path: impl AsRef<Path>) -> Result<Vec<ExternalConversation>, ImportReadError> {
    read_export_counted(path).map(|(rows, _)| rows)
}

pub fn read_export_counted(path: impl AsRef<Path>) -> Result<(Vec<ExternalConversation>, usize), ImportReadError> {
    let real = resolve_regular_file(path)?;
    let mut file = File::open(&real)?;
    let metadata = file.metadata()?;
    let mtime_ms = match metadata.modified()?.duration_since(UNIX_EPOCH) {
        Ok(v) => v.as_secs_f64() * 1000.0,
        Err(v) => -v.duration().as_secs_f64() * 1000.0,
    };
    let mut signature = [0u8; 4];
    let mut count = 0;
    while count < 4 {
        let read = file.read(&mut signature[count..])?;
        if read == 0 {
            break;
        }
        count += read;
    }
    file.seek(SeekFrom::Start(0))?;
    if count == 4 && signature[0..2] == [0x50, 0x4b] && matches!(signature[2], 0x03 | 0x05 | 0x07) {
        return crate::reader_zip::read_zip(file, mtime_ms);
    }
    if metadata.len() > CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES {
        return Err(ImportReadError(format!("{} is {} bytes; the import refuses conversation files above {CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES} bytes", real.display(), metadata.len())));
    }
    read_json_counted(file, mtime_ms)
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Array,
    Object,
}
#[derive(Clone, Copy, PartialEq)]
enum State {
    ValueOrEnd,
    Value,
    KeyOrEnd,
    Key,
    Colon,
    CommaOrEnd,
}
struct Frame {
    kind: Kind,
    state: State,
    selected: bool,
    key: JsString,
}
#[derive(Clone, Copy, PartialEq)]
enum Lexer {
    Idle,
    String,
    Number,
    Literal,
}
#[derive(Clone, Copy, PartialEq)]
enum Number {
    Minus,
    Zero,
    Integer,
    FractionStart,
    Fraction,
    ExponentStart,
    ExponentSign,
    Exponent,
}
struct Capture {
    depth: usize,
    text: String,
}
struct Invalid {
    position: usize,
    line: usize,
    column: usize,
    reason: &'static str,
    before: Vec<u16>,
    after: Vec<u16>,
}
struct Parser {
    frames: Vec<Frame>,
    root_started: bool,
    selected_array: bool,
    results: Vec<ExternalConversation>,
    skipped: usize,
    lexer: Lexer,
    escaped: bool,
    unicode_remaining: u8,
    key_text: Option<String>,
    string_is_key: bool,
    literal: &'static [u8],
    literal_index: usize,
    number: Number,
    capture: Option<Capture>,
    mtime_ms: f64,
    position: usize,
    line: usize,
    line_start: usize,
    previous_cr: bool,
    previous: VecDeque<u16>,
    invalid: Option<Invalid>,
}
impl Parser {
    fn new(mtime_ms: f64) -> Self {
        Self {
            frames: vec![],
            root_started: false,
            selected_array: false,
            results: vec![],
            skipped: 0,
            lexer: Lexer::Idle,
            escaped: false,
            unicode_remaining: 0,
            key_text: None,
            string_is_key: false,
            literal: b"",
            literal_index: 0,
            number: Number::Zero,
            capture: None,
            mtime_ms,
            position: 0,
            line: 1,
            line_start: 0,
            previous_cr: false,
            previous: VecDeque::new(),
            invalid: None,
        }
    }
    fn fail(&mut self, reason: Option<&'static str>) {
        let frame = self.frames.last();
        let reason = reason.unwrap_or_else(|| match frame {
            None if self.root_started => "Unexpected non-whitespace character after JSON",
            Some(f) if f.state == State::KeyOrEnd => "Expected property name or '}'",
            Some(f) if f.state == State::Key => "Expected double-quoted property name",
            Some(f) if f.state == State::Colon => "Expected ':' after property name",
            Some(f) if f.state == State::CommaOrEnd => {
                if f.kind == Kind::Array {
                    "Expected ',' or ']' after array element"
                } else {
                    "Expected ',' or '}' after property value"
                }
            }
            _ => "unexpectedToken",
        });
        self.invalid = Some(Invalid {
            position: self.position,
            line: self.line,
            column: self.position - self.line_start + 1,
            reason,
            before: self.previous.iter().copied().collect(),
            after: vec![],
        });
        self.capture = None;
    }
    fn begin_value(&mut self, c: char) -> bool {
        let Some(parent) = self.frames.last_mut() else {
            if self.root_started {
                self.fail(None);
                return false;
            }
            self.root_started = true;
            self.selected_array = c == '[';
            return self.selected_array;
        };
        if parent.state != State::Value && parent.state != State::ValueOrEnd {
            self.fail(None);
            return false;
        }
        if parent.selected {
            self.capture = Some(Capture {
                depth: self.frames.len(),
                text: c.to_string(),
            });
        }
        let selected = self.frames.len() == 1
            && self.frames[0].kind == Kind::Object
            && self.frames[0].key == "conversations";
        if selected {
            self.results.clear();
            self.skipped = 0;
            self.selected_array = c == '[';
        }
        self.frames.last_mut().expect("parent").state = State::CommaOrEnd;
        selected && c == '['
    }
    fn complete_value(&mut self, remove_current: Option<char>) {
        if !self
            .capture
            .as_ref()
            .is_some_and(|c| c.depth == self.frames.len())
        {
            return;
        }
        let mut capture = self.capture.take().expect("selected capture");
        if let Some(c) = remove_current {
            capture.text.truncate(capture.text.len() - c.len_utf8());
        }
        // Record syntax has already passed the same scanner as the wrapper.
        match json_value::parse(&capture.text).ok().and_then(|entry| normalize_lossless(&entry, self.mtime_ms)) {
            Some(row) => self.results.push(row),
            None => self.skipped += 1,
        }
    }
    fn end_number(&mut self, current: Option<char>) {
        if !matches!(
            self.number,
            Number::Zero | Number::Integer | Number::Fraction | Number::Exponent
        ) {
            self.fail(Some(match self.number {
                Number::Minus => "No number after minus sign",
                Number::FractionStart => "Unterminated fractional number",
                _ => "Exponent part is missing a number",
            }));
            return;
        }
        self.lexer = Lexer::Idle;
        self.complete_value(current);
    }
    fn read_number(&mut self, c: char) -> bool {
        let digit = c.is_ascii_digit();
        match self.number {
            Number::Minus => {
                if !digit {
                    self.fail(Some("No number after minus sign"));
                } else {
                    self.number = if c == '0' {
                        Number::Zero
                    } else {
                        Number::Integer
                    };
                }
                return true;
            }
            Number::Zero | Number::Integer => {
                if digit {
                    if self.number == Number::Zero {
                        self.fail(Some("Unexpected number"));
                    }
                    return true;
                }
                if c == '.' {
                    self.number = Number::FractionStart;
                    return true;
                }
                if c == 'e' || c == 'E' {
                    self.number = Number::ExponentStart;
                    return true;
                }
            }
            Number::FractionStart => {
                if !digit {
                    self.fail(Some("Unterminated fractional number"));
                } else {
                    self.number = Number::Fraction;
                }
                return true;
            }
            Number::Fraction => {
                if digit {
                    return true;
                }
                if c == 'e' || c == 'E' {
                    self.number = Number::ExponentStart;
                    return true;
                }
            }
            Number::ExponentStart => {
                if c == '+' || c == '-' {
                    self.number = Number::ExponentSign;
                    return true;
                }
                if !digit {
                    self.fail(Some("Exponent part is missing a number"));
                } else {
                    self.number = Number::Exponent;
                }
                return true;
            }
            Number::ExponentSign => {
                if !digit {
                    self.fail(Some("Exponent part is missing a number"));
                } else {
                    self.number = Number::Exponent;
                }
                return true;
            }
            Number::Exponent => {
                if digit {
                    return true;
                }
            }
        }
        self.end_number(Some(c));
        false
    }
    fn step(&mut self, c: char) {
        if let Some(capture) = &mut self.capture {
            capture.text.push(c);
        }
        if self.lexer == Lexer::String {
            if let Some(key) = &mut self.key_text {
                if key.len() < 96 {
                    key.push(c);
                } else {
                    self.key_text = None;
                }
            }
            if self.unicode_remaining != 0 {
                if !c.is_ascii_hexdigit() {
                    self.fail(Some("Bad Unicode escape"));
                } else {
                    self.unicode_remaining -= 1;
                }
                return;
            }
            if self.escaped {
                self.escaped = false;
                if c == 'u' {
                    self.unicode_remaining = 4;
                } else if !"\"\\/bfnrt".contains(c) {
                    self.fail(Some("Bad escaped character"));
                }
                return;
            }
            if c == '\\' {
                self.escaped = true;
                return;
            }
            if c < '\u{0020}' {
                self.fail(Some("Bad control character in string literal"));
                return;
            }
            if c == '"' {
                self.lexer = Lexer::Idle;
                if self.string_is_key {
                    let frame = self.frames.last_mut().expect("key frame");
                    frame.key = self
                        .key_text
                        .as_deref()
                        .map(JsString::from_json)
                        .unwrap_or_default();
                    frame.state = State::Colon;
                } else {
                    self.complete_value(None);
                }
                self.key_text = None;
            }
            return;
        }
        if self.lexer == Lexer::Literal {
            if c as u32 != self.literal[self.literal_index] as u32 {
                self.fail(Some(if c == '"' {
                    "Unexpected string"
                } else if c == '-' || c.is_ascii_digit() {
                    "Unexpected number"
                } else {
                    "unexpectedToken"
                }));
                return;
            }
            self.literal_index += 1;
            if self.literal_index == self.literal.len() {
                self.lexer = Lexer::Idle;
                self.complete_value(None);
            }
            return;
        }
        if self.lexer == Lexer::Number && self.read_number(c) {
            return;
        }
        if self.invalid.is_some() {
            return;
        }
        if matches!(c, ' ' | '\t' | '\r' | '\n') {
            return;
        }
        match c {
            ']' | '}' => {
                let expected = if c == ']' { Kind::Array } else { Kind::Object };
                if !self.frames.last().is_some_and(|f| {
                    f.kind == expected
                        && matches!(
                            f.state,
                            State::CommaOrEnd | State::ValueOrEnd | State::KeyOrEnd
                        )
                }) {
                    self.fail(None);
                    return;
                }
                self.frames.pop();
                self.complete_value(None);
            }
            ',' => {
                if let Some(frame) = self
                    .frames
                    .last_mut()
                    .filter(|f| f.state == State::CommaOrEnd)
                {
                    frame.state = if frame.kind == Kind::Array {
                        State::Value
                    } else {
                        State::Key
                    };
                } else {
                    self.fail(None);
                }
            }
            ':' => {
                if let Some(frame) = self.frames.last_mut().filter(|f| f.state == State::Colon) {
                    frame.state = State::Value;
                } else {
                    self.fail(None);
                }
            }
            '"' => {
                self.string_is_key = self.frames.last().is_some_and(|f| {
                    f.kind == Kind::Object && matches!(f.state, State::Key | State::KeyOrEnd)
                });
                if self.string_is_key {
                    self.key_text = (self.frames.len() == 1).then(|| "\"".into());
                } else {
                    self.begin_value(c);
                }
                self.lexer = Lexer::String;
            }
            '[' | '{' => {
                let selected = self.begin_value(c);
                self.frames.push(Frame {
                    kind: if c == '[' { Kind::Array } else { Kind::Object },
                    state: if c == '[' {
                        State::ValueOrEnd
                    } else {
                        State::KeyOrEnd
                    },
                    selected,
                    key: JsString::default(),
                });
            }
            't' | 'f' | 'n' => {
                self.begin_value(c);
                self.literal = match c {
                    't' => b"true",
                    'f' => b"false",
                    _ => b"null",
                };
                self.literal_index = 1;
                self.lexer = Lexer::Literal;
            }
            '-' | '0'..='9' => {
                self.begin_value(c);
                self.number = if c == '-' {
                    Number::Minus
                } else if c == '0' {
                    Number::Zero
                } else {
                    Number::Integer
                };
                self.lexer = Lexer::Number;
            }
            _ => self.fail(None),
        }
    }
    fn write(&mut self, text: &str) {
        for c in text.chars() {
            if self.invalid.is_none() {
                self.step(c);
            }
            let mut buffer = [0; 2];
            let units = c.encode_utf16(&mut buffer);
            if let Some(error) = &mut self.invalid {
                error.after.extend(
                    units
                        .iter()
                        .copied()
                        .take(10usize.saturating_sub(error.after.len())),
                );
            }
            for &unit in units.iter() {
                self.previous.push_back(unit);
                if self.previous.len() > 10 {
                    self.previous.pop_front();
                }
            }
            if c == '\r' {
                self.line += 1;
                self.line_start = self.position + 1;
            }
            if c == '\n' {
                if !self.previous_cr {
                    self.line += 1;
                }
                self.line_start = self.position + 1;
            }
            self.previous_cr = c == '\r';
            self.position += units.len();
        }
    }
    fn finish(mut self) -> Result<(Vec<ExternalConversation>, usize), ImportReadError> {
        if self.invalid.is_none() && self.lexer == Lexer::Number {
            self.end_number(None);
        }
        if self.invalid.is_none() && self.lexer == Lexer::String {
            self.fail(Some(if self.unicode_remaining != 0 {
                "Bad Unicode escape"
            } else if self.escaped {
                "unexpectedEnd"
            } else {
                "Unterminated string"
            }));
        }
        if self.invalid.is_none() && (!self.root_started || self.lexer == Lexer::Literal) {
            self.fail(Some("unexpectedEnd"));
        }
        if self.invalid.is_none() && !self.frames.is_empty() {
            if matches!(
                self.frames.last().expect("frame").state,
                State::Value | State::ValueOrEnd
            ) {
                self.fail(Some("unexpectedEnd"));
            } else {
                self.fail(None);
            }
        }
        if let Some(error) = self.invalid {
            let message = if error.reason == "unexpectedEnd" {
                "Unexpected end of JSON input".to_owned()
            } else if error.reason == "unexpectedToken" {
                let token = String::from_utf16_lossy(&error.after[..error.after.len().min(1)]);
                let excerpt = String::from_utf16_lossy(&[error.before, error.after].concat());
                format!(
                    "Unexpected token '{token}', {}\"{excerpt}\"{} is not valid JSON",
                    if error.position >= 10 { "..." } else { "" },
                    if error.position + 10 < self.position {
                        "..."
                    } else {
                        ""
                    }
                )
            } else {
                format!(
                    "{}{} at position {} (line {} column {})",
                    error.reason,
                    if error.reason.ends_with("JSON") {
                        ""
                    } else {
                        " in JSON"
                    },
                    error.position,
                    error.line,
                    error.column
                )
            };
            return Err(ImportReadError(format!(
                "ChatGPT export did not contain valid JSON: {message}"
            )));
        }
        if !self.selected_array {
            return Err(ImportReadError(
                "ChatGPT export JSON is not a conversations array".into(),
            ));
        }
        Ok((self.results, self.skipped))
    }
}

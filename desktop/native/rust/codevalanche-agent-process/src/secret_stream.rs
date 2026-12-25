//! Incremental owner-policy stream recognizer; UTF-16 offsets match the wire reference.
use crate::redaction;
use std::{cell::RefCell, rc::Rc};
#[path = "secret_stream_json.rs"]
mod json;
#[path = "secret_stream_source.rs"]
mod source;
use source::{Reader, View};
pub trait SecretStreamReader {
    fn len(&self) -> usize;
    fn read(&self, start: usize, end: usize) -> Vec<u16>;
    fn origin(&self, start: usize, end: usize) -> (usize, usize);
}
#[derive(Default, Clone)]
pub struct SecretStreamSource(Rc<RefCell<Vec<u16>>>);
impl SecretStreamSource {
    pub fn append(&self, text: &[u16]) -> usize {
        let mut raw = self.0.borrow_mut();
        let start = raw.len();
        raw.extend_from_slice(text);
        start
    }
}
impl SecretStreamReader for SecretStreamSource {
    fn len(&self) -> usize {
        self.0.borrow().len()
    }
    fn read(&self, start: usize, end: usize) -> Vec<u16> {
        self.0.borrow()[start..end].to_vec()
    }
    fn origin(&self, start: usize, end: usize) -> (usize, usize) {
        (start, end)
    }
}
#[derive(Debug, Clone, serde::Serialize)]
pub struct SecretEdit {
    pub start: usize,
    pub end: usize,
    pub text: Vec<u16>,
}
type Event = (usize, u16);
const MARKER: &str = "[REDACTED]";
fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}
fn string(text: &[u16]) -> String {
    String::from_utf16_lossy(text)
}
fn word(c: u16) -> bool {
    (48..=57).contains(&c) || (65..=90).contains(&c) || (97..=122).contains(&c) || c == 95
}
fn alpha(c: u16) -> bool {
    (65..=90).contains(&c) || (97..=122).contains(&c)
}
fn space(c: u16) -> bool {
    matches!(c,9..=13|32|160|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}
fn delimiter(c: u16) -> bool {
    space(c) || [59, 39, 34, 96].contains(&c)
}
fn bare(c: u16) -> bool {
    word(c) || c == 45
}
fn marker_events(offset: usize) -> Vec<Event> {
    units(MARKER)
        .into_iter()
        .enumerate()
        .map(|(i, c)| (offset + i, c))
        .collect()
}

struct LiteralStage {
    view: Rc<View>,
    key: Vec<u16>,
    matched: usize,
    start: usize,
    failure: Vec<usize>,
}
impl LiteralStage {
    fn new(input: Reader, key: &str) -> Self {
        let key = units(key);
        let mut failure = vec![0; key.len()];
        let mut length = 0;
        for i in 1..key.len() {
            while length > 0 && key[i] != key[length] {
                length = failure[length - 1]
            }
            if key[i] == key[length] {
                length += 1
            }
            failure[i] = length
        }
        Self {
            view: View::new(input),
            key,
            matched: 0,
            start: 0,
            failure,
        }
    }
    fn release(&mut self, count: usize, out: &mut Vec<Event>) {
        let output = self.view.reference(self.start, self.start + count);
        for i in 0..count {
            out.push((output + i, self.key[i]))
        }
        self.start += count;
        self.matched -= count
    }
    fn push(&mut self, index: usize, code: u16) -> Vec<Event> {
        let mut out = vec![];
        while self.matched > 0 && code != self.key[self.matched] {
            let count = self.matched - self.failure[self.matched - 1];
            self.release(count, &mut out)
        }
        if code == self.key[self.matched] {
            if self.matched == 0 {
                self.start = index
            }
            self.matched += 1;
            if self.matched == self.key.len() {
                let offset = self.view.replace(self.start, index + 1, &units(MARKER));
                self.matched = 0;
                out.extend(marker_events(offset))
            }
        } else {
            let output = self.view.reference(index, index + 1);
            out.push((output, code))
        }
        out
    }
    fn finish(&mut self) -> Vec<Event> {
        let mut out = vec![];
        if self.matched > 0 {
            self.release(self.matched, &mut out)
        }
        out
    }
    fn trailing(&self, text: &[u16]) -> bool {
        let mut matched = 0;
        for code in text {
            while matched > 0 && *code != self.key[matched] {
                matched = self.failure[matched - 1]
            }
            if *code == self.key[matched] {
                matched += 1
            }
            if matched == self.key.len() {
                matched = self.failure[matched - 1]
            }
        }
        matched > 0
    }
}
/// One bare token shape the stream recognizes: the two Node shapes (`sk-`,
/// `ghp_`, six body characters) followed by every vendor shape of the shared
/// list in `codevalanche-redaction` (whose own `ghp_` is covered by the Node one).
#[derive(Clone)]
struct StreamShape {
    prefix: Vec<u16>,
    min: usize,
    max: Option<usize>,
    body: fn(u16) -> bool,
}
fn shared_body(body: codevalanche_redaction::Body) -> fn(u16) -> bool {
    use codevalanche_redaction::Body;
    match body {
        Body::Word => word,
        Body::WordDash => bare,
        Body::AlnumDash => |c| word(c) && c != 95 || c == 45,
        Body::Alnum => |c| word(c) && c != 95,
        Body::UpperDigit => |c| (48..=57).contains(&c) || (65..=90).contains(&c),
    }
}
fn stream_shapes() -> Vec<StreamShape> {
    let mut shapes: Vec<StreamShape> = Vec::new();
    for shape in codevalanche_redaction::STREAM_OVERRIDES.iter().chain(codevalanche_redaction::SHAPES) {
        let prefix = units(shape.prefix);
        if shapes.iter().any(|known| known.prefix == prefix) {
            continue;
        }
        shapes.push(StreamShape { prefix, min: shape.min, max: shape.max, body: shared_body(shape.body) });
    }
    shapes
}
struct BareStage {
    input: Reader,
    view: Rc<View>,
    previous_word: bool,
    shapes: Vec<StreamShape>,
    prefix: Vec<u16>,
    /// The shape whose whole prefix is in `prefix`, counting body characters.
    shape: Option<usize>,
    start: usize,
    count: usize,
    /// The shape being masked past its minimum, and how many body characters it has.
    masking: Option<(usize, usize)>,
}
impl BareStage {
    fn new(input: Reader) -> Self {
        Self {
            view: View::new(input.clone()),
            input,
            previous_word: false,
            shapes: stream_shapes(),
            prefix: vec![],
            shape: None,
            start: 0,
            count: 0,
            masking: None,
        }
    }
    fn pass(&mut self, start: usize, end: usize, out: &mut Vec<u16>) {
        let text = self.input.read(start, end);
        self.view.reference(start, end);
        out.extend(&text);
        if let Some(last) = text.last() {
            self.previous_word = word(*last)
        }
    }
    fn reset(&mut self) {
        self.prefix.clear();
        self.shape = None;
        self.count = 0;
    }
    fn push(&mut self, index: usize, code: u16) -> Vec<u16> {
        let mut out = vec![];
        if let Some((ordinal, masked)) = self.masking {
            let shape = &self.shapes[ordinal];
            if (shape.body)(code) && shape.max.is_none_or(|max| masked < max) {
                self.masking = Some((ordinal, masked + 1));
                self.view.extend(index + 1);
                return out;
            }
            self.masking = None;
            self.previous_word = true
        }
        if !self.prefix.is_empty() {
            if let Some(ordinal) = self.shape {
                let shape = &self.shapes[ordinal];
                if (shape.body)(code) {
                    self.count += 1;
                    if self.count == shape.min {
                        self.view.replace(self.start, index + 1, &units(MARKER));
                        out.extend(units(MARKER));
                        self.masking = Some((ordinal, self.count));
                        self.reset();
                    }
                    return out;
                }
                self.pass(self.start, index, &mut out);
                self.reset();
            } else {
                self.prefix.push(code);
                let prefix = &self.prefix;
                if self.shapes.iter().any(|s| s.prefix.starts_with(prefix)) {
                    self.shape = self.shapes.iter().position(|s| s.prefix == *prefix);
                    return out;
                }
                self.prefix.pop();
                self.pass(self.start, index, &mut out);
                self.reset();
            }
        }
        if !self.previous_word && self.shapes.iter().any(|s| s.prefix[0] == code) {
            self.start = index;
            self.prefix.push(code);
            self.shape = self.shapes.iter().position(|s| s.prefix == self.prefix);
            self.count = 0;
            return out;
        }
        self.view.reference(index, index + 1);
        out.push(code);
        self.previous_word = word(code);
        out
    }
    fn finish(&mut self) -> Vec<u16> {
        let mut out = vec![];
        if !self.prefix.is_empty() {
            self.pass(self.start, self.input.len(), &mut out)
        }
        self.reset();
        self.masking = None;
        self.previous_word = false;
        out
    }
}
#[derive(Clone, Copy, PartialEq)]
enum AssignmentMode {
    Idle,
    NameSpace,
    Value,
    Slash,
    Unquoted,
    Pending,
    Trailing,
    Quoted,
}
#[derive(Clone)]
struct Quote {
    prefix: usize,
    value: usize,
    quote: &'static str,
    escape: bool,
    close: Option<usize>,
    checked_word: bool,
    partial: Option<usize>,
}
struct AssignmentStage {
    input: Reader,
    view: Rc<View>,
    mode: AssignmentMode,
    pending: usize,
    value_start: usize,
    value_end: usize,
    suffix_indices: Vec<usize>,
    word_length: usize,
    first_alpha: bool,
    prefix: usize,
    slash: usize,
    quote: Option<Quote>,
}
impl AssignmentStage {
    fn new(input: Reader) -> Self {
        Self {
            view: View::new(input.clone()),
            input,
            mode: AssignmentMode::Idle,
            pending: 0,
            value_start: 0,
            value_end: 0,
            suffix_indices: vec![],
            word_length: 0,
            first_alpha: false,
            prefix: 0,
            slash: 0,
            quote: None,
        }
    }
    fn pass(&self, start: usize, end: usize, out: &mut Vec<Event>) {
        let text = self.input.read(start, end);
        let output = self.view.reference(start, end);
        out.extend(text.into_iter().enumerate().map(|(i, c)| (output + i, c)))
    }
    fn mask(&self, start: usize, end: usize, out: &mut Vec<Event>) {
        let output = self.view.replace(start, end, &units(MARKER));
        out.extend(marker_events(output))
    }
    fn reset_word(&mut self) {
        self.suffix_indices.clear();
        self.word_length = 0;
        self.first_alpha = false
    }
    fn name_start(&self) -> Option<usize> {
        let first = *self.suffix_indices.first()?;
        let last = *self.suffix_indices.last()?;
        let suffix = self.input.read(first, last + 1);
        let upper = string(&suffix).to_ascii_uppercase();
        for key in ["API_KEY", "PASSWORD", "SECRET", "TOKEN"] {
            if !upper.ends_with(key) {
                continue;
            }
            let index = suffix.len() - key.len();
            if self.word_length == key.len()
                || (self.first_alpha
                    && self.word_length > key.len()
                    && index > 0
                    && suffix[index - 1] == 95)
            {
                return self.suffix_indices.get(index).copied();
            }
        }
        None
    }
    fn assigned_name(&self) -> String {
        let head = string(&self.input.read(self.prefix.saturating_sub(64), self.prefix));
        let tail = string(
            &self
                .input
                .read(self.prefix, self.value_start.saturating_sub(1)),
        );
        let head = head
            .chars()
            .rev()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<String>();
        head + tail.trim_end()
    }
    fn resolve_pending(&mut self, end: usize, space_follows: bool, out: &mut Vec<Event>) -> bool {
        let value = string(&self.input.read(self.pending, end));
        let assigned = self.assigned_name();
        let name = assigned.trim_end_matches('=').trim_end();
        if !redaction::is_assignment_literal(&value)
            || redaction::is_assignment_code_in_context(&assigned, &value, "")
            || redaction::is_no_key(name, !name.contains(|c: char| c.is_ascii_lowercase()), &value)
        {
            self.pass(self.pending, end, out)
        } else if space_follows && bare_reference(&value) {
            self.value_end = end;
            self.mode = AssignmentMode::Trailing;
            return true;
        } else {
            self.mask(self.pending, end, out)
        }
        self.mode = AssignmentMode::Idle;
        self.reset_word();
        false
    }
    fn resolve_trailing(&mut self, end: usize, code: Option<u16>, out: &mut Vec<Event>) {
        let following = code.map(|c| string(&[c])).unwrap_or_default();
        let value = string(&self.input.read(self.pending, self.value_end));
        if redaction::is_assignment_code_in_context("", &value, &following) {
            self.pass(self.pending, end, out)
        } else {
            self.mask(self.pending, self.value_end, out);
            self.pass(self.value_end, end, out)
        }
        self.mode = AssignmentMode::Idle;
        self.reset_word()
    }
    fn push(&mut self, index: usize, code: u16) -> Vec<Event> {
        let mut out = vec![];
        self.push_into(index, code, &mut out);
        out
    }
    fn push_into(&mut self, index: usize, code: u16, out: &mut Vec<Event>) {
        if self.mode == AssignmentMode::Quoted {
            self.quoted(index, code, out);
            return;
        }
        if self.mode == AssignmentMode::Pending {
            if !delimiter(code) {
                return;
            }
            if self.resolve_pending(index, space(code), out) {
                return;
            }
        }
        if self.mode == AssignmentMode::Trailing {
            if space(code) {
                return;
            }
            self.resolve_trailing(index, Some(code), out)
        }
        if self.mode == AssignmentMode::Unquoted {
            if !delimiter(code) {
                self.view.extend(index + 1);
                return;
            }
            self.mode = AssignmentMode::Idle;
            self.reset_word()
        }
        if self.mode == AssignmentMode::Slash {
            if code == 34 || code == 39 {
                self.pass(self.slash, index + 1, out);
                self.begin_quote(index + 1, if code == 34 { "\\\"" } else { "\\'" });
                return;
            }
            self.mask(self.slash, index, out);
            self.mode = AssignmentMode::Unquoted;
            self.push_into(index, code, out);
            return;
        }
        if self.mode == AssignmentMode::Value
            && index == self.value_start
            && [61, 62, 126].contains(&code)
        {
            self.mode = AssignmentMode::Idle;
            self.reset_word()
        }
        if self.mode == AssignmentMode::Value {
            if space(code) {
                self.pass(index, index + 1, out);
                return;
            }
            if code == 92 {
                self.slash = index;
                self.mode = AssignmentMode::Slash;
                return;
            }
            if code == 34 || code == 39 {
                self.pass(index, index + 1, out);
                self.begin_quote(index + 1, if code == 34 { "\"" } else { "'" });
                return;
            }
            if !delimiter(code) {
                self.pending = index;
                self.mode = AssignmentMode::Pending;
                return;
            }
            self.mode = AssignmentMode::Idle;
            self.reset_word()
        }
        if self.mode == AssignmentMode::NameSpace {
            if space(code) {
                self.pass(index, index + 1, out);
                return;
            }
            if code == 61 {
                self.pass(index, index + 1, out);
                self.mode = AssignmentMode::Value;
                self.value_start = index + 1;
                return;
            }
            self.mode = AssignmentMode::Idle;
            self.reset_word()
        }
        if !word(code) {
            if let Some(start) = self.name_start() {
                if code == 61 || space(code) {
                    self.prefix = start;
                    self.mode = if code == 61 {
                        AssignmentMode::Value
                    } else {
                        AssignmentMode::NameSpace
                    };
                    self.value_start = index + 1
                }
            }
            self.pass(index, index + 1, out);
            self.reset_word();
            return;
        }
        if self.word_length == 0 {
            self.first_alpha = alpha(code)
        }
        self.word_length += 1;
        self.suffix_indices.push(index);
        if self.suffix_indices.len() > 9 {
            self.suffix_indices.remove(0);
        }
        self.pass(index, index + 1, out)
    }
    fn begin_quote(&mut self, value: usize, quote: &'static str) {
        self.quote = Some(Quote {
            prefix: self.prefix,
            value,
            quote,
            escape: false,
            close: None,
            checked_word: false,
            partial: None,
        });
        self.mode = AssignmentMode::Quoted
    }
    fn replay(&mut self, start: usize, end: usize, out: &mut Vec<Event>) {
        self.mode = AssignmentMode::Idle;
        self.quote = None;
        self.reset_word();
        for index in start..end {
            let code = self
                .input
                .read(index, index + 1)
                .first()
                .copied()
                .unwrap_or(0);
            self.push_into(index, code, out)
        }
    }
    fn resolve_quote(&mut self, end: usize, lookahead: bool, out: &mut Vec<Event>) {
        let Some(q) = self.quote.clone() else { return };
        let text = self.input.read(q.prefix, end);
        let found = redaction::read_owner_assignment(&string(&text));
        if let Some(close) = q.close {
            if found
                .as_ref()
                .is_some_and(|m| m.end == close - q.prefix && m.end_quote == q.quote)
            {
                let value_end = close - q.quote.len();
                if q.partial.is_none() {
                    self.mask(q.value, value_end, out)
                } else {
                    self.view.extend(value_end)
                }
                self.pass(value_end, close, out);
                self.mode = AssignmentMode::Idle;
                self.quote = None;
                self.reset_word();
                if lookahead {
                    if let Some(code) = text.last() {
                        self.push_into(end - 1, *code, out)
                    }
                }
                return;
            }
        }
        let mut replay = q.value;
        if let Some(found) = found.filter(|m| m.quote == q.quote) {
            replay = q.prefix + found.end;
            if q.partial.is_none() {
                self.mask(q.value, replay, out)
            }
        }
        self.replay(replay, end, out)
    }
    fn quoted(&mut self, index: usize, code: u16, out: &mut Vec<Event>) {
        let Some(mut q) = self.quote.clone() else {
            return;
        };
        if q.close.is_some() {
            self.resolve_quote(index + 1, true, out);
            return;
        }
        let quote_code = *q.quote.as_bytes().last().unwrap() as u16;
        if q.quote.len() == 1 {
            if q.escape {
                q.escape = false
            } else if code == 92 {
                q.escape = true
            } else if code == quote_code {
                q.close = Some(index + 1);
                self.quote = Some(q);
                return;
            }
        } else if q.escape {
            q.escape = false;
            if code == quote_code {
                q.close = Some(index + 1);
                self.quote = Some(q);
                return;
            }
        } else if code == 92 {
            q.escape = true
        }
        if !q.checked_word && space(code) {
            q.checked_word = true;
            let found =
                redaction::read_owner_assignment(&string(&self.input.read(q.prefix, index + 1)));
            if found.is_some_and(|m| m.quote == q.quote && m.end == index - q.prefix) {
                q.partial = Some(index);
                self.mask(q.value, index, out)
            }
        }
        self.quote = Some(q)
    }
    fn finish(&mut self) -> Vec<Event> {
        let mut out = vec![];
        while self.mode == AssignmentMode::Quoted {
            self.resolve_quote(self.input.len(), false, &mut out)
        }
        if self.mode == AssignmentMode::Pending {
            self.resolve_pending(self.input.len(), false, &mut out);
        }
        if self.mode == AssignmentMode::Trailing {
            self.resolve_trailing(self.input.len(), None, &mut out)
        }
        if self.mode == AssignmentMode::Slash {
            self.mask(self.slash, self.input.len(), &mut out)
        }
        self.mode = AssignmentMode::Idle;
        self.reset_word();
        self.quote = None;
        out
    }
}
fn bare_reference(value: &str) -> bool {
    regex::Regex::new(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$")
        .unwrap()
        .is_match(value)
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Undecided,
    Plain,
    Json,
    JsonSafe,
}
pub struct SecretTextStream {
    source: Rc<dyn SecretStreamReader>,
    known: Vec<LiteralStage>,
    known_secrets: Vec<String>,
    assignment: AssignmentStage,
    bare: BareStage,
    plain_view: Rc<View>,
    mode: Mode,
    line_start: usize,
    published_through: usize,
    json_prefix_blocked: bool,
    grammar: Option<json::JsonPrefix>,
    json_edits: Vec<SecretEdit>,
    output: Vec<u16>,
}
impl SecretTextStream {
    pub fn new(source: Rc<dyn SecretStreamReader>, known_secrets: Vec<String>) -> Self {
        let plain_view = View::new(Reader::Raw(source.clone()));
        let mut previous = Reader::View(plain_view.clone());
        let mut known = vec![];
        for key in known_secrets.iter().filter(|s| !s.is_empty()) {
            let stage = LiteralStage::new(previous, key);
            previous = Reader::View(stage.view.clone());
            known.push(stage)
        }
        let assignment = AssignmentStage::new(previous);
        let bare = BareStage::new(Reader::View(assignment.view.clone()));
        Self {
            source,
            known,
            known_secrets,
            assignment,
            bare,
            plain_view,
            mode: Mode::Undecided,
            line_start: 0,
            published_through: 0,
            json_prefix_blocked: false,
            grammar: None,
            json_edits: vec![],
            output: vec![],
        }
    }
    fn after_known(&mut self, ordinal: usize, index: usize, code: u16) {
        if ordinal < self.known.len() {
            let events = self.known[ordinal].push(index, code);
            for (i, c) in events {
                self.after_known(ordinal + 1, i, c)
            }
        } else {
            let events = self.assignment.push(index, code);
            for (i, c) in events {
                self.output.extend(self.bare.push(i, c))
            }
        }
    }
    fn plain(&mut self, index: usize, code: u16) {
        let output = self.plain_view.reference(index, index + 1);
        self.after_known(0, output, code)
    }
    fn publish_json_prefix(&mut self, end: usize) {
        if self.json_prefix_blocked || !self.grammar.as_ref().is_some_and(|g| g.boundary()) {
            return;
        }
        let segment = self.source.read(self.published_through, end);
        let text = string(&segment);
        if segment.contains(&92)
            || segment.contains(&61)
            || self.known.iter().any(|s| s.trailing(&segment))
            || redaction::owner_plain(&text, &self.known_secrets) != text
        {
            self.json_prefix_blocked = true;
            return;
        }
        self.output.extend(segment);
        self.published_through = end
    }
    pub fn push(&mut self, start: usize, text: &[u16]) -> Vec<u16> {
        for (offset, code) in text.iter().copied().enumerate() {
            let index = start + offset;
            if code == 10 {
                self.finish_line(index);
                self.output.push(10);
                self.line_start = index + 1;
                self.published_through = self.line_start;
                self.json_prefix_blocked = false;
                self.mode = Mode::Undecided;
                self.grammar = None;
                continue;
            }
            if self.mode == Mode::Undecided {
                if space(code) {
                    if !self
                        .known_secrets
                        .iter()
                        .any(|k| k.encode_utf16().next().is_some_and(space))
                    {
                        self.output.push(code);
                        self.published_through = index + 1
                    }
                    continue;
                }
                self.mode = if code == 123 || code == 91 {
                    Mode::Json
                } else {
                    Mode::Plain
                };
                if self.mode == Mode::Json {
                    let mut grammar = json::JsonPrefix::new();
                    grammar.push(code);
                    self.grammar = Some(grammar);
                    self.publish_json_prefix(index + 1)
                }
                if self.mode == Mode::Plain {
                    for previous in self.published_through..=index {
                        let code = self.source.read(previous, previous + 1)[0];
                        self.plain(previous, code)
                    }
                }
            } else if self.mode == Mode::Plain {
                self.plain(index, code)
            } else if !self.grammar.as_mut().unwrap().push(code) {
                self.grammar = None;
                self.mode = Mode::Plain;
                for previous in self.published_through..=index {
                    let code = self.source.read(previous, previous + 1)[0];
                    self.plain(previous, code)
                }
            } else if self.mode == Mode::JsonSafe {
                if !self
                    .known_secrets
                    .iter()
                    .any(|k| k.encode_utf16().next().is_some_and(space))
                {
                    self.output.push(code);
                    self.published_through = index + 1
                }
            } else {
                self.publish_json_prefix(index + 1);
                if !self.grammar.as_ref().unwrap().complete() || space(code) {
                    continue;
                }
                let raw = self.source.read(self.line_start, index + 1);
                let raw_text = string(&raw);
                if !self.known.iter().any(|s| s.trailing(&raw))
                    && redaction::owner_plain(&raw_text, &self.known_secrets) == raw_text
                    && redaction::owner_json_changes(&raw_text, &self.known_secrets).0 == raw_text
                {
                    self.output
                        .extend_from_slice(&raw[self.published_through - self.line_start..]);
                    self.published_through = index + 1;
                    self.mode = Mode::JsonSafe
                }
            }
        }
        std::mem::take(&mut self.output)
    }
    fn finish_line(&mut self, end: usize) {
        if self.mode == Mode::Undecided {
            for index in self.published_through..end {
                let code = self.source.read(index, index + 1)[0];
                self.plain(index, code)
            }
        }
        if self.mode == Mode::Json || self.mode == Mode::JsonSafe {
            let raw = self.source.read(self.line_start, end);
            let raw_text = string(&raw);
            if valid_json(&raw_text) {
                let (projected, changes) =
                    redaction::owner_json_changes(&raw_text, &self.known_secrets);
                let projected = units(&projected);
                self.output
                    .extend_from_slice(&projected[self.published_through - self.line_start..]);
                for change in changes {
                    let start = self.line_start + change.start;
                    let stop = self.line_start + change.end;
                    let raw = self.source.read(start, stop);
                    let projected = serde_json::from_str::<String>(&string(&raw))
                        .map(|s| redaction::owner(&s, &self.known_secrets))
                        .and_then(|s| serde_json::to_string(&s))
                        .unwrap_or_else(|_| "\"[REDACTED]\"".into());
                    self.json_edits.push(SecretEdit {
                        start,
                        end: stop,
                        text: units(&projected),
                    })
                }
            } else {
                for index in self.published_through..end {
                    let code = self.source.read(index, index + 1)[0];
                    self.plain(index, code)
                }
            }
        }
        for ordinal in 0..self.known.len() {
            let events = self.known[ordinal].finish();
            for (index, code) in events {
                self.after_known(ordinal + 1, index, code)
            }
        }
        let events = self.assignment.finish();
        for (index, code) in events {
            self.output.extend(self.bare.push(index, code))
        }
        self.output.extend(self.bare.finish());
        self.grammar = None;
    }
    pub fn finish(&mut self) -> Vec<u16> {
        let end = self.source.len();
        self.finish_line(end);
        self.mode = Mode::Undecided;
        self.line_start = end;
        self.published_through = end;
        self.json_prefix_blocked = false;
        std::mem::take(&mut self.output)
    }
    pub fn edits(&self) -> Vec<SecretEdit> {
        let mut edits = self.bare.view.edits();
        edits.extend(self.json_edits.clone());
        edits.sort_by_key(|e| e.start);
        edits
    }
    pub fn release(&mut self) {
        for stage in &self.known {
            stage.view.release()
        }
        self.known.clear();
        self.assignment.view.release();
        self.bare.view.release();
        self.plain_view.release();
        self.json_edits.clear();
        self.output.clear();
        self.grammar = None
    }
}
fn valid_json(text: &str) -> bool {
    use serde::Deserialize;
    let mut parser = serde_json::Deserializer::from_str(text);
    serde::de::IgnoredAny::deserialize(&mut parser).is_ok() && parser.end().is_ok()
}

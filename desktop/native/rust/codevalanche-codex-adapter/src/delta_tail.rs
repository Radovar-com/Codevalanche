//! What an item says besides its answer (a command's output, reasoning) comes
//! in pieces, and each piece is masked alone. The end of a piece that may be
//! the start of a key waits for the next one, so the two are masked together.
use codevalanche_agent_process::redaction::{owner, FormsStream};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

/// More than any key or key file: past it, what waits is shown, masked.
const LIMIT: usize = 64 * 1024;
/// A name that says a secret follows, with the value as far as it is known; or
/// the start of such a name.
static NAMED: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?i:[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE)[ \t]*=[ \t]*(?:"[^"\r\n]*|'[^'\r\n]*|[^\s;"'`]*))$|\b[A-Z][A-Z0-9_]*$"#).ok()
});
static HEADER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"-----BEGIN [A-Z0-9 ]{0,60}-{0,5}$").ok());
static WHOLE_FILE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)").ok()
});
static KEY_FILE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"-----(BEGIN|END) (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----").ok());

/// A key file printed by a command, whole or as far as it came.
pub(crate) fn without_key_files(text: &str) -> String {
    if !text.contains("-----BEGIN ") {
        return text.to_owned();
    }
    WHOLE_FILE.as_ref().map_or_else(|| text.to_owned(), |file| file.replace_all(text, "[REDACTED]").into_owned())
}
fn in_a_key(c: char) -> bool {
    c.is_ascii_alphanumeric() || "_-.".contains(c)
}
/// Where the part of `text` begins that a next piece can still turn into a key.
fn open_at(text: &str, known: &[String]) -> usize {
    let mut at = text.len();
    let word = text.char_indices().rev().take_while(|(_, c)| in_a_key(*c)).last().map_or(at, |(start, _)| start);
    for shape in codevalanche_redaction::STREAM_OVERRIDES.iter().chain(codevalanche_redaction::SHAPES) {
        if text[word..].contains(shape.prefix) || ends_with_start_of(text, shape.prefix).is_some() {
            at = at.min(word);
        }
    }
    for secret in known {
        at = at.min(ends_with_start_of(text, secret).unwrap_or(at));
    }
    if let Some(found) = NAMED.as_ref().and_then(|named| named.find(text)) {
        at = at.min(found.start());
    }
    if let Some(found) = KEY_FILE.as_ref().and_then(|file| file.captures_iter(text).last()).filter(|found| &found[1] == "BEGIN") {
        at = at.min(found.get(0).map_or(at, |all| all.start()));
    }
    if let Some(found) = HEADER.as_ref().and_then(|header| header.find(text)) {
        at = at.min(found.start());
    }
    if let Some(start) = ends_with_start_of(text, "-----BEGIN ") {
        at = at.min(start);
    }
    at
}
/// Where the longest end of `text` begins that `whole` starts with, not all of it.
fn ends_with_start_of(text: &str, whole: &str) -> Option<usize> {
    (1..whole.len()).rev().filter(|size| whole.is_char_boundary(*size)).find(|size| text.ends_with(&whole[..*size])).map(|size| text.len() - size)
}

struct Tail {
    method: String,
    /// The piece's own frame, without its text.
    params: Value,
    text: String,
    /// Then a signed token, a `Bearer` or a URL's password, over the masked text.
    forms: FormsStream,
}
#[derive(Default)]
pub(crate) struct DeltaTails(Vec<Tail>);

fn item_of(params: &Value) -> &Value {
    if params["itemId"].is_null() { &params["item"]["id"] } else { &params["itemId"] }
}
fn thread_of(params: &Value) -> &Value {
    if params["threadId"].is_null() { &params["thread"]["id"] } else { &params["threadId"] }
}
fn same(a: &Value, b: &Value) -> bool {
    a.is_null() || b.is_null() || a == b
}

impl DeltaTails {
    pub(crate) fn holds(method: &str, params: &Value) -> bool {
        method.starts_with("item/") && method != "item/agentMessage/delta" && params["delta"].is_string()
    }
    /// The piece with what waited before it and without what has to wait;
    /// `None` when all of it waits.
    pub(crate) fn push(&mut self, method: &str, mut params: Value, known: &[String]) -> Option<Value> {
        let delta = params["delta"].take();
        let mut tail = match self.0.iter().position(|tail| tail.method == method && tail.params == params) {
            Some(at) => self.0.remove(at),
            None => Tail { method: method.to_owned(), params: params.clone(), text: String::new(), forms: FormsStream::default() },
        };
        tail.text.push_str(delta.as_str().unwrap_or_default());
        let at = open_at(&tail.text, known);
        let rest = if tail.text.len() - at <= LIMIT { tail.text.split_off(at) } else { String::new() };
        let whole = std::mem::replace(&mut tail.text, rest);
        // With its name still beside it: `forms` may show the name alone.
        let text = tail.forms.push(&owner(&without_key_files(&whole), known));
        self.0.push(tail);
        params["delta"] = json!(text);
        (!text.is_empty()).then_some(params)
    }
    /// What waited of the item or turn this event moves past, to be shown first.
    pub(crate) fn before(&mut self, method: &str, params: &Value, known: &[String]) -> Vec<(String, Value)> {
        let item = item_of(params);
        let piece = Self::holds(method, params).then(|| { let mut frame = params.clone(); frame["delta"] = Value::Null; frame });
        self.release(known, |tail| {
            same(thread_of(params), thread_of(&tail.params))
                && (method == "turn/completed" && same(&params["turn"]["id"], &tail.params["turnId"])
                    || !item.is_null() && item == item_of(&tail.params) && !(tail.method == method && piece.as_ref() == Some(&tail.params)))
        })
    }
    pub(crate) fn finish(&mut self, known: &[String]) -> Vec<(String, Value)> {
        self.release(known, |_| true)
    }
    fn release(&mut self, known: &[String], ends: impl Fn(&Tail) -> bool) -> Vec<(String, Value)> {
        let (ended, kept) = std::mem::take(&mut self.0).into_iter().partition(ends);
        self.0 = kept;
        ended.into_iter().filter_map(|Tail { method, mut params, text, mut forms }| {
            let text = forms.push(&owner(&without_key_files(&text), known)) + &forms.flush();
            params["delta"] = json!(text);
            (!text.is_empty()).then_some((method, params))
        }).collect()
    }
}

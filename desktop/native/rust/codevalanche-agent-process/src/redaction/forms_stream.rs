//! `known_forms` over a text that arrives in pieces. A value waits until it
//! ends; the name before it, and everything else, passes at once.
use super::answer::{journal_forms_from, whole_values, LINE_NAME, LINE_VALUE};
use regex::Regex;
use std::sync::LazyLock;

/// More than any such value: past it, what waits is shown, masked.
const LIMIT: usize = 64 * 1024;
/// So much of the shown text is kept, to know what a value belongs to.
const CONTEXT: usize = 1024;

/// A text ending inside a value, or inside the first letters of a signed token:
/// the name, then the value as far as it came.
static OPEN: LazyLock<Option<[Regex; 6]>> = LazyLock::new(|| {
    Some([
        Regex::new(r"()(?-u:\b)(?:e|ey|eyJ[A-Za-z0-9_.-]*)$").ok()?,
        Regex::new(r"(?i)((?-u:\b)bearer\s+)[A-Za-z0-9._~+/-]*=*$").ok()?,
        Regex::new(r#"(?i)("(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase)|pwd)"\s*:\s*")(?:[^"\\\n]|\\[^\n])*\\?$"#).ok()?,
        // What follows on the line tells code from a value.
        Regex::new(r#"(?i)([A-Za-z0-9_.-]*(?:password|passwd|passphrase)[ \t]*=[ \t]*)[^\s"'`\\&;,<>()\[\]{}][^\n]*$"#).ok()?,
        Regex::new(r#"(?i)((?-u:\b)[a-z][a-z0-9+.-]{1,20}://[^\s/:@"]+:)[^\s/@"]*$"#).ok()?,
        Regex::new(&format!("{LINE_NAME}{LINE_VALUE}*$")).ok()?,
    ])
});

#[derive(Default)]
pub struct FormsStream {
    /// The end of what was shown, as it came, then what waits.
    text: String,
    shown: usize,
}

impl FormsStream {
    /// What can be shown now; empty when all of it waits.
    pub fn push(&mut self, piece: &str) -> String {
        self.text.push_str(piece);
        let end = OPEN.as_ref().map_or(self.text.len(), |open| {
            open.iter().filter_map(|form| form.captures(&self.text)).filter_map(|found| found.get(1)).map(|name| name.end()).min().unwrap_or(self.text.len())
        });
        // An address still open may stand in a value that has ended already.
        let end = if end < self.text.len() { whole_values(&self.text, end) } else { end };
        let end = end.max(self.shown);
        self.show(if self.text.len() - end > LIMIT { self.text.len() } else { end })
    }
    /// The text ends here: what waited is shown, masked.
    pub fn flush(&mut self) -> String {
        self.show(self.text.len())
    }
    pub fn waits(&self) -> bool {
        self.shown < self.text.len()
    }
    fn show(&mut self, end: usize) -> String {
        let out = journal_forms_from(self.text[..end].to_owned(), self.shown);
        self.shown = end;
        let mut old = end.saturating_sub(CONTEXT);
        while !self.text.is_char_boundary(old) {
            old += 1;
        }
        self.text.drain(..old);
        self.shown -= old;
        out
    }
}

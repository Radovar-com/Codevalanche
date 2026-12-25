//! An answer shown while it is written, masked as `answer` masks the whole.
//! A key can arrive cut between two chunks, so what may still become part of
//! one waits: a word that starts like a vendor's token until it ends, a value
//! after `token =` until its line ends. Everything else passes at once.
use super::{answer, answer::{is_code, no_value, quote_at, quoted_end, waits_for_the_next_line}, DIAGNOSTIC};
use regex::Regex;
use std::sync::LazyLock;

/// The words a masked value can start with, besides the shared vendor shapes.
const STARTS: [&str; 9] = ["eyj", "sk-", "ghp_", "aiza", "ya29.", "gocspx-", "1//", "-----begin", "authorization"];
static PREFIXES: LazyLock<Vec<String>> = LazyLock::new(|| {
    STARTS.iter().map(|start| (*start).to_owned())
        .chain(codevalanche_redaction::SHAPES.iter().map(|shape| shape.prefix.to_ascii_lowercase()))
        .collect()
});
const KEY_NAME: &str = r#""(?:[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|passwd|passphrase|credential)|pwd)""#;
/// From here on the line holds, or can hold, a value that has to be masked.
static VALUE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(&format!(r"(?i)(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE)[ \t]*=|{KEY_NAME}\s*(?::|$)|authorization\s*(?::|$)|-----BEGIN|\\u")).ok()
});
/// The value ends with its word, not with the line.
static WORD_VALUE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?i)(?:(?-u:\b)bearer\s+[A-Za-z0-9._~+/-]*=*|://[^\s/:@"]+:[^\s/@"]*)$"#).ok()
});
/// The value stands on a later line.
static CONTINUES: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(&format!(r"(?i)(?:{KEY_NAME}\s*:?|authorization\s*:?|authorization\s*:\s*(?:bearer|basic))\s*$")).ok()
});
static PEM: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)-----(BEGIN|END) (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----").ok()
});

/// A line longer than this is read from its last part only: no label stands
/// that far from its value, and each chunk costs the same however long it is.
const READ: usize = 1024;

/// So much text after a name shows whether it stands without a value.
const DECIDES: usize = 160;

#[derive(Default)]
pub struct AnswerStream {
    /// The text since the last line that ended with nothing open.
    context: String,
    /// What was shown of it.
    shown: String,
    /// A value is open: nothing more is shown before its line ends.
    waits: bool,
}

impl AnswerStream {
    /// The text that can be shown now; empty when all of it waits.
    pub fn push(&mut self, text: &str) -> String {
        let mut out = String::new();
        for piece in text.split_inclusive('\n') {
            self.context.push_str(piece);
            if piece.ends_with('\n') {
                self.waits = continues(&self.context);
                if !self.waits {
                    out.push_str(&self.show(self.context.len()));
                    self.context.clear();
                    self.shown.clear();
                }
            } else if !self.waits {
                let ready = settled(&self.context);
                let value = first_value(&self.context, ready);
                // Asked again until what follows the name is known, or too long for that.
                self.waits = value.is_some_and(|(at, open)| open && self.context.len() > at + DECIDES);
                let end = ready.min(value.map_or(self.context.len(), |(at, _)| at));
                out.push_str(&self.show(end));
                self.forget(end);
            }
        }
        out
    }

    /// Drops the start of a long line once all of it is shown.
    fn forget(&mut self, end: usize) {
        if self.waits || end < self.context.len() || end <= 2 * READ {
            return;
        }
        let Some((at, _)) = self.context.char_indices().find(|(at, c)| *at >= end - READ && !in_a_word(*c)) else { return };
        let rest = masked(&self.context[at..]);
        if self.shown.ends_with(&rest) {
            self.context.drain(..at);
            self.shown = rest;
        }
    }

    /// The text ends here, or something else is shown next. What was held is
    /// shown; if the text goes on after all, its key still does not.
    pub fn flush(&mut self) -> String {
        self.show(self.context.len())
    }

    fn show(&mut self, end: usize) -> String {
        let text = &self.context[..end];
        let masked = masked(text);
        if masked.len() < self.shown.len() && self.shown.starts_with(&masked) {
            return String::new();
        }
        // Shorter than all of `shown` only when a mask reaches back into text
        // that a flush let through: the mask follows it.
        let common = self.shown.char_indices().zip(masked.chars())
            .find(|((_, shown), masked)| shown != masked)
            .map_or(self.shown.len(), |((at, _), _)| at);
        let new = masked[common..].to_owned();
        self.shown = masked;
        new
    }
}

/// Where the first value may stand, and whether its line has to be waited for.
/// A name that is known to have none is passed, once what shows it is `ready`.
fn first_value(text: &str, ready: usize) -> Option<(usize, bool)> {
    let Some(value) = VALUE.as_ref() else { return Some((0, true)) };
    for found in value.find_iter(text) {
        let start = text[..found.start()].rfind(|c: char| !c.is_ascii_alphanumeric() && c != '_').map_or(0, |at| at + text[at..].chars().next().map_or(1, char::len_utf8));
        let end = text.len() - text[found.end()..].trim_start_matches([' ', '\t']).len();
        let shown = found.as_str().ends_with('=').then(|| no_value(&text[..start], &text[start..end], &text[end..])).flatten();
        match shown {
            Some(size) if end + size <= ready => {}
            Some(_) => return Some((found.start(), false)),
            None => return Some((found.start(), true)),
        }
    }
    None
}

fn may_hold_a_key(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    PREFIXES.iter().any(|prefix| lower.contains(prefix.as_str())) || lower.contains("bearer") || lower.contains("://")
        || VALUE.as_ref().is_none_or(|value| value.is_match(text))
}

fn masked(text: &str) -> String {
    if may_hold_a_key(text) { answer(text) } else { text.to_owned() }
}

fn in_a_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || "_-./+=~".contains(c)
}

/// How much of an unfinished line no later chunk can turn into a key.
fn settled(text: &str) -> usize {
    let word = text.char_indices().rev().find(|(_, c)| !in_a_word(*c)).map_or(0, |(at, c)| at + c.len_utf8());
    let lower = text[word..].to_ascii_lowercase();
    let begins = if PREFIXES.iter().any(|prefix| lower.contains(prefix.as_str())) {
        word
    } else {
        PREFIXES.iter().filter_map(|prefix| {
            (1..prefix.len()).rev().find(|size| lower.ends_with(&prefix[..*size])).map(|size| text.len() - size)
        }).min().unwrap_or(text.len())
    };
    let value = WORD_VALUE.as_ref().map_or(Some(0), |value| value.find(text).map(|found| found.start()));
    begins.min(value.unwrap_or(text.len()))
}

/// The lines so far end inside a value, so the next one belongs to it.
fn continues(text: &str) -> bool {
    if !may_hold_a_key(text) {
        return false;
    }
    let (Some(pem), Some(next), Some(patterns)) = (PEM.as_ref(), CONTINUES.as_ref(), DIAGNOSTIC.as_ref()) else { return true };
    if pem.captures_iter(text).last().is_some_and(|mark| mark[1].eq_ignore_ascii_case("BEGIN")) || next.is_match(text) {
        return true;
    }
    patterns.labels.find_iter(text).any(|label| {
        let rest = &text[label.end()..];
        if waits_for_the_next_line(&text[..label.start()], rest) {
            return true;
        }
        let quote = quote_at(rest);
        let open = quote.is_some_and(|quote| quoted_end(rest, quote).1);
        // Nothing but the quote or the `\` so far: the value may start below.
        if rest.trim_end() == "\\" || open && quote.is_some_and(|quote| rest[quote.len()..].trim().is_empty()) {
            return true;
        }
        if is_code(&text[..label.start()], label.as_str(), rest) {
            return false;
        }
        match quote {
            Some(_) => open,
            None => rest.trim_end_matches(['\r', '\n']).ends_with('\\') && rest.trim_end().lines().count() == rest.lines().filter(|line| line.ends_with('\\')).count(),
        }
    })
}

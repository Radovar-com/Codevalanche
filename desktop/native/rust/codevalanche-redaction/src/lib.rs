//! The single list of vendor secret-token shapes that every Codevalanche
//! redactor masks.
//!
//! Before this crate each redactor carried its own copy of the list, and the
//! copies drifted: the agent's own output (`codevalanche-agent-process`) and
//! the run history (`codevalanche-agent-runtime`) knew `ghp_` but not the
//! fine-grained `github_pat_` tokens, which is the shape that leaked on
//! 7 November 2026. A redactor now asks this crate instead of keeping a list.
//!
//! The crate only knows *shapes* (a vendor prefix plus a body). Assignment
//! rules (`TOKEN=...`), JSON key rules and `Authorization:` headers stay with
//! each redactor, because they differ on purpose per surface.
//!
//! Every pattern is anchored at a word start: the character before the
//! prefix must not be an ASCII letter, digit or `_`, so `xghp_...` or
//! `my_github_pat_...` inside a longer identifier are left alone, the same
//! way the ECMAScript `\b` rules of the Node originals behaved.

use regex::Regex;
use std::sync::LazyLock;

/// What replaces a masked token. Identical to the redactors' own marker so a
/// reader never sees two spellings.
pub const REDACTED: &str = "[REDACTED]";

/// Which characters a token body may contain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Body {
    /// `[A-Za-z0-9_]`
    Word,
    /// `[A-Za-z0-9_-]`
    WordDash,
    /// `[A-Za-z0-9-]`
    AlnumDash,
    /// `[A-Za-z0-9]`
    Alnum,
    /// `[0-9A-Z]`
    UpperDigit,
}

impl Body {
    /// True when `c` may appear in a token body of this kind.
    pub fn accepts(self, c: char) -> bool {
        match self {
            Body::Word => c.is_ascii_alphanumeric() || c == '_',
            Body::WordDash => c.is_ascii_alphanumeric() || c == '_' || c == '-',
            Body::AlnumDash => c.is_ascii_alphanumeric() || c == '-',
            Body::Alnum => c.is_ascii_alphanumeric(),
            Body::UpperDigit => c.is_ascii_digit() || c.is_ascii_uppercase(),
        }
    }
    fn class(self) -> &'static str {
        match self {
            Body::Word => "[A-Za-z0-9_]",
            Body::WordDash => "[A-Za-z0-9_-]",
            Body::AlnumDash => "[A-Za-z0-9-]",
            Body::Alnum => "[A-Za-z0-9]",
            Body::UpperDigit => "[0-9A-Z]",
        }
    }
}

/// One vendor token shape: a literal prefix, then `min..=max` body characters.
#[derive(Debug, Clone, Copy)]
pub struct TokenShape {
    /// Stable name, used in tests and diagnostics (never the token itself).
    pub name: &'static str,
    /// The literal prefix, in the case the vendor issues it.
    pub prefix: &'static str,
    pub body: Body,
    pub min: usize,
    /// `None` = as many body characters as follow (greedy).
    pub max: Option<usize>,
}

const fn shape(name: &'static str, prefix: &'static str, body: Body, min: usize, max: Option<usize>) -> TokenShape {
    TokenShape { name, prefix, body, min, max }
}

include!("shapes_generated.rs");

static COMPILED: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    SHAPES
        .iter()
        .map(|shape| {
            let repeat = match shape.max {
                Some(max) => format!("{{{},{}}}", shape.min, max),
                None => format!("{{{},}}", shape.min),
            };
            Regex::new(&format!("{}{}{}", regex::escape(shape.prefix), shape.body.class(), repeat)).unwrap()
        })
        .collect()
});

static LOWER_PREFIXES: LazyLock<Vec<String>> =
    LazyLock::new(|| SHAPES.iter().map(|shape| shape.prefix.to_ascii_lowercase()).collect());

fn word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// One token found in a text: byte range and how many bytes of it are the
/// vendor prefix (a streaming redactor keeps a frame boundary after it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Found {
    pub start: usize,
    pub end: usize,
    pub prefix_len: usize,
}

/// Cheap pre-check used by redactors that skip work on text with no trigger:
/// true when the text contains any vendor prefix (ASCII case-insensitive).
pub fn has_trigger(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    LOWER_PREFIXES.iter().any(|p| lower.contains(p.as_str()))
}

/// Every vendor token in `text`, sorted by start, non-overlapping (the
/// earliest, then longest, match wins).
pub fn find(text: &str) -> Vec<Found> {
    let mut all = Vec::new();
    for (shape, pattern) in SHAPES.iter().zip(COMPILED.iter()) {
        let mut at = 0;
        while at <= text.len() {
            let Some(m) = pattern.find_at(text, at) else { break };
            if text[..m.start()].chars().next_back().is_some_and(word_char) {
                at = m.start() + text[m.start()..].chars().next().map_or(1, char::len_utf8);
                continue;
            }
            all.push(Found { start: m.start(), end: m.end(), prefix_len: shape.prefix.len() });
            at = m.end().max(m.start() + 1);
        }
    }
    all.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
    let mut out: Vec<Found> = Vec::with_capacity(all.len());
    for found in all {
        if out.last().is_some_and(|last| found.start < last.end) {
            continue;
        }
        out.push(found);
    }
    out
}

/// `text` with every vendor token replaced by [`REDACTED`].
pub fn mask(text: &str) -> String {
    mask_with(text, REDACTED)
}

/// True when `text` holds at least one vendor token. For the checks that
/// refuse or flag a text instead of masking it (publishing, project files,
/// stored connection fields).
pub fn contains_token(text: &str) -> bool {
    has_trigger(text) && !find(text).is_empty()
}

/// `text` with every vendor token replaced by `marker`, for the surfaces
/// whose own redactor already spells its marker differently (`[redacted]`,
/// `[redacted:secret]`), so one line never mixes two spellings.
pub fn mask_with(text: &str, marker: &str) -> String {
    if !has_trigger(text) {
        return text.to_owned();
    }
    let found = find(text);
    if found.is_empty() {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for token in found {
        out.push_str(&text[copied..token.start]);
        out.push_str(marker);
        copied = token.end;
    }
    out.push_str(&text[copied..]);
    out
}

#[cfg(test)]
mod tests;

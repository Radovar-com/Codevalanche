//! Streaming secret redaction for interactive PTY output.
//!
//! A faithful port of the retired Node secret redactor. Parity with it is not
//! a nice-to-have: it is asserted chunk by chunk against fixtures that the
//! production Node redactor produced before it was deleted
//! (`fixtures/pty-redaction/parity.json`), including the HOLD-BACK TIMING, not
//! just the final bytes. The fixtures are the surviving authority; the
//! generator itself was deleted on 2026-09-02 as duplicate-with-Rust.
//!
//! Three properties are load-bearing, and the second is the one a naive port
//! gets wrong:
//!
//!  1. It runs BEFORE the replay log. Redacting on the way out of the ring
//!     would still leave the plaintext in process memory, which is what an
//!     attached debugger, a crash dump and a transcript file all read.
//!
//!  2. It is STREAMING-SAFE. A PTY chooses its own chunk boundaries, so a
//!     64-character key routinely arrives as two frames. A per-frame matcher
//!     sees neither half as a secret and forwards both, and the screen — which
//!     concatenates them — shows the key in full. So any trailing run that
//!     could still become a secret is WITHHELD and re-evaluated when the next
//!     chunk arrives. The hold is bounded and drained at session end.
//!
//!  3. It does not corrupt escape sequences. Matching runs against a PLAIN-TEXT
//!     PROJECTION with escape segments removed, so a key a colouring tool split
//!     with an SGR sequence is still matched; the rewrite then walks the
//!     ORIGINAL text and drops only the matched plain characters, re-emitting
//!     every escape control byte untouched. Credentials in string-sequence
//!     payloads are redacted separately before publication.
//!
//! ## Why UTF-16
//!
//! The `.cjs` operates on JavaScript strings: `length`, `charCodeAt`, `slice`,
//! `indexOf` and `endsWith` all count UTF-16 code units, and every bound in the
//! contract (`MAX_HOLD_BACK_CHARS`, `minTokenLength`) is stated in those units.
//! This module therefore works on `Vec<u16>` and converts only at the boundary.
//! Working on `char`s or bytes would silently disagree with the shipped
//! redactor the first time a non-ASCII byte crossed a hold-back edge.
//!
//! Law A4: the secret is never logged. A redaction event carries a shape id, a
//! character count and a non-reversible fingerprint — never the value.

use std::collections::BTreeMap;

use super::pty::{RedactedChunk, RedactionUnavailable, Redactor};

/// What a redacted span is replaced with. Fixed width, never value-derived.
pub const PLACEHOLDER: &str = "[redacted:secret]";

/// Shortest env value that may be treated as a secret. Below this a "secret" is
/// almost always a flag (`1`, `true`, `dev`) and redacting it would blank out
/// ordinary output for no security gain.
pub const MIN_SECRET_LENGTH: usize = 8;

/// Generic shape hold window. Known values may require a longer window.
/// Retained state has a finite per-session budget derived from this floor
/// and the longest known secret; excessive raw escape padding is refused.
pub const MAX_HOLD_BACK_CHARS: usize = 512;

/// Shortest partial that triggers a hold-back. A 1-character hold would fire
/// whenever a prompt happened to end with the first character of a secret.
pub const MIN_HOLD_BACK_CHARS: usize = 4;

/// Shortest partial of a shape MARKER that triggers a hold-back. The
/// one-character prefixes are `s`, `g`, `A` and `B`, so holding at k=1 would
/// withhold the last character of any chunk ending in one of four very common
/// letters.
pub const MIN_MARKER_HOLD_BACK_CHARS: usize = 2;

/// Written as numeric escapes, never as literal bytes. A control character
/// typed into a source file lands on disk as a raw byte, survives review
/// invisibly, and has twice silently changed the meaning of a matcher.
const ESC: u16 = 0x001b;
const BEL: u16 = 0x0007;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Charset {
    Alnum,
    AlnumUnderscore,
    AlnumDashUnderscore,
    Token68,
}

struct Shape {
    id: &'static str,
    marker: &'static str,
    charset: Charset,
    min_token_length: usize,
}

/// High-confidence secret SHAPES, for values Codevalanche does not hold and so
/// cannot enumerate.
///
/// The marker is deliberately KEPT in the output and only the token body is
/// replaced: `sk-` and `Bearer ` are public constants that identify what was
/// suppressed, they reveal nothing, and leaving them makes the line readable
/// instead of a wall of placeholders.
const SHAPES: &[Shape] = &[
    Shape {
        id: "openai_style_key",
        marker: "sk-",
        charset: Charset::AlnumDashUnderscore,
        min_token_length: 16,
    },
    Shape {
        id: "github_pat_fine",
        marker: "github_pat_",
        charset: Charset::AlnumUnderscore,
        min_token_length: 20,
    },
    Shape {
        id: "github_pat",
        marker: "ghp_",
        charset: Charset::Alnum,
        min_token_length: 20,
    },
    Shape {
        id: "github_oauth",
        marker: "gho_",
        charset: Charset::Alnum,
        min_token_length: 20,
    },
    Shape {
        id: "github_user",
        marker: "ghu_",
        charset: Charset::Alnum,
        min_token_length: 20,
    },
    Shape {
        id: "github_server",
        marker: "ghs_",
        charset: Charset::Alnum,
        min_token_length: 20,
    },
    Shape {
        id: "github_refresh",
        marker: "ghr_",
        charset: Charset::Alnum,
        min_token_length: 20,
    },
    Shape {
        id: "google_api_key",
        marker: "AIza",
        charset: Charset::AlnumDashUnderscore,
        min_token_length: 30,
    },
    Shape {
        id: "bearer_token",
        marker: "Bearer ",
        charset: Charset::Token68,
        min_token_length: 16,
    },
    // RV2b r9 N3: the shapes the other surfaces already mask (codevalanche
    // redaction, the terminal selection, the updater diagnostics).
    Shape {
        id: "basic_credential",
        marker: "Basic ",
        charset: Charset::Token68,
        min_token_length: 16,
    },
    Shape {
        id: "xai_key",
        marker: "xai-",
        charset: Charset::AlnumDashUnderscore,
        min_token_length: 20,
    },
    Shape { id: "slack_bot", marker: "xoxb-", charset: Charset::AlnumDashUnderscore, min_token_length: 10 },
    Shape { id: "slack_user", marker: "xoxp-", charset: Charset::AlnumDashUnderscore, min_token_length: 10 },
    Shape { id: "slack_app", marker: "xoxa-", charset: Charset::AlnumDashUnderscore, min_token_length: 10 },
    Shape { id: "slack_refresh", marker: "xoxr-", charset: Charset::AlnumDashUnderscore, min_token_length: 10 },
    Shape { id: "slack_session", marker: "xoxs-", charset: Charset::AlnumDashUnderscore, min_token_length: 10 },
    Shape { id: "slack_config", marker: "xoxe-", charset: Charset::AlnumDashUnderscore, min_token_length: 10 },
    Shape { id: "slack_org", marker: "xoxo-", charset: Charset::AlnumDashUnderscore, min_token_length: 10 },
];

/// Env var names whose VALUE is a provider credential. Mirrors
/// `CODEVALANCHE_DESKTOP_SECRET_PROVIDER_ENV_VARS` in `secrets-ipc.cjs`.
pub const SECRET_ENV_NAMES: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "XAI_API_KEY",
    "ZAI_API_KEY",
    "MOONSHOT_API_KEY",
    "META_API_KEY",
    "GROQ_API_KEY",
];

/// Name shapes that mark a value as credential-like even when Codevalanche did
/// not put it there. Deliberately name-driven: a variable literally called
/// `*_API_KEY` is declaring what it holds.
pub const SECRET_NAME_MARKERS: &[&str] = &[
    "API_KEY",
    "APIKEY",
    // Underscore-delimited on purpose: `_TOKEN` catches GITHUB_TOKEN and
    // HF_TOKEN, while a bare `TOKEN` would also catch TOKENIZER_PATH and start
    // redacting a model path out of the user's build output.
    "_TOKEN",
    "TOKEN_",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
    "PRIVATE_KEY",
];

/// Names that are a credential on their own, with no delimiter to key off.
pub const SECRET_EXACT_NAMES: &[&str] = &["TOKEN", "PASSWORD", "SECRET"];

pub fn looks_like_secret_name(name: &str) -> bool {
    let upper = name.to_uppercase();
    SECRET_ENV_NAMES.contains(&upper.as_str())
        || SECRET_EXACT_NAMES.contains(&upper.as_str())
        || SECRET_NAME_MARKERS
            .iter()
            .any(|marker| upper.contains(marker))
}

/// FNV-1a, 32 bit. A stable identifier for "the same secret was redacted again"
/// that is not the secret and cannot be walked back to it.
pub fn fingerprint(value: &[u16]) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in value {
        hash ^= u32::from(*unit & 0x00ff);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("fp1:{hash:08x}")
}

#[derive(Debug, Clone)]
pub struct Secret {
    pub name: String,
    value: Vec<u16>,
    fingerprint: String,
}

impl Secret {
    pub fn new(name: &str, value: &str) -> Self {
        let value: Vec<u16> = value.encode_utf16().collect();
        let fingerprint = fingerprint(&value);
        Self {
            name: name.to_owned(),
            value,
            fingerprint,
        }
    }
}

/// Enumerates the secrets Codevalanche itself is holding, from the environment
/// it is about to hand (or refuse to hand) to a shell.
///
/// This is the "enumerate at the seam" half of the design. Shapes catch keys
/// Codevalanche has never seen; this catches the ones it has — including
/// providers whose key format nobody can pattern-match — exactly, with no false
/// positives, because it is matching literal values.
pub fn collect_secret_values(env: &BTreeMap<String, String>) -> Vec<Secret> {
    let mut seen: Vec<String> = Vec::new();
    let mut secrets: Vec<Secret> = Vec::new();
    for (name, value) in env {
        if !looks_like_secret_name(name) {
            continue;
        }
        let trimmed = value.trim();
        if trimmed.encode_utf16().count() < MIN_SECRET_LENGTH
            || seen.iter().any(|entry| entry == trimmed)
        {
            continue;
        }
        seen.push(trimmed.to_owned());
        secrets.push(Secret::new(name, trimmed));
    }
    // Longest first: a secret that contains another as a substring must win, or
    // the shorter match would split the longer one and re-expose its tail.
    secrets.sort_by_key(|secret| std::cmp::Reverse(secret.value.len()));
    secrets
}

// ---------------------------------------------------------------------------
// UTF-16 helpers, mirroring the JS string operations the `.cjs` uses
// ---------------------------------------------------------------------------

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn text_of(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn index_of(haystack: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    (from..=haystack.len().saturating_sub(needle.len()))
        .find(|start| &haystack[*start..*start + needle.len()] == needle)
}

/// `String#lastIndexOf(needle, from)`: the greatest start index `<= from`.
fn last_index_of(haystack: &[u16], needle: &[u16], from: isize) -> Option<isize> {
    if needle.is_empty() || needle.len() > haystack.len() || from < 0 {
        return None;
    }
    let highest = (haystack.len() - needle.len()) as isize;
    let mut start = from.min(highest);
    while start >= 0 {
        let at = start as usize;
        if &haystack[at..at + needle.len()] == needle {
            return Some(start);
        }
        start -= 1;
    }
    None
}

fn ends_with(haystack: &[u16], needle: &[u16]) -> bool {
    needle.len() <= haystack.len() && &haystack[haystack.len() - needle.len()..] == needle
}

fn is_ascii_alphanumeric(code: u16) -> bool {
    (48..=57).contains(&code) || (65..=90).contains(&code) || (97..=122).contains(&code)
}

fn is_token_character(charset: Charset, code: u16) -> bool {
    if is_ascii_alphanumeric(code) {
        return true;
    }
    match charset {
        Charset::Alnum => false,
        Charset::AlnumUnderscore => code == 95,
        Charset::AlnumDashUnderscore => code == 95 || code == 45,
        // RFC 7235 token68, the character set a Bearer credential may use.
        Charset::Token68 => matches!(code, 45 | 46 | 95 | 126 | 43 | 47 | 61),
    }
}

// ---------------------------------------------------------------------------
// Segmentation, projection, matching
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SegmentKind {
    Plain,
    Escape,
}

#[derive(Debug, Clone, Copy)]
struct Segment {
    kind: SegmentKind,
    start: usize,
    end: usize,
}

/// Index just past the escape sequence starting at `start`, or `None` if the
/// text ended mid-sequence.
fn find_escape_sequence_end(text: &[u16], start: usize) -> Option<usize> {
    if start + 1 >= text.len() {
        return None;
    }
    let introducer = text[start + 1];
    if introducer == u16::from(b'[') {
        let mut index = start + 2;
        while index < text.len() {
            let code = text[index];
            // Parameter and intermediate bytes, then one final byte 0x40-0x7E.
            if (0x30..=0x3f).contains(&code) || (0x20..=0x2f).contains(&code) {
                index += 1;
                continue;
            }
            return Some(index + 1);
        }
        return None;
    }
    if matches!(
        introducer,
        c if c == u16::from(b']') || c == u16::from(b'P') || c == u16::from(b'X')
            || c == u16::from(b'^') || c == u16::from(b'_')
    ) {
        // String sequences run to BEL or to ST (ESC \).
        let mut index = start + 2;
        while index < text.len() {
            if text[index] == BEL {
                return Some(index + 1);
            }
            if text[index] == ESC && index + 1 < text.len() && text[index + 1] == u16::from(b'\\') {
                return Some(index + 2);
            }
            if text[index] == ESC {
                return None;
            }
            index += 1;
        }
        return None;
    }
    let mut index = start + 1;
    while index < text.len() {
        let code = text[index];
        if (0x20..=0x2f).contains(&code) {
            index += 1;
            continue;
        }
        return Some(index + 1);
    }
    None
}

/// Splits text into escape and plain segments. A final incomplete escape means
/// the caller must withhold that tail rather than publish half a sequence.
fn segment_text(text: &[u16]) -> Vec<Segment> {
    let mut segments = Vec::new();
    let mut index = 0;
    let mut plain_from = 0;
    while index < text.len() {
        if text[index] != ESC {
            index += 1;
            continue;
        }
        if index > plain_from {
            segments.push(Segment {
                kind: SegmentKind::Plain,
                start: plain_from,
                end: index,
            });
        }
        match find_escape_sequence_end(text, index) {
            None => {
                // Truncated escape: everything from ESC on is incomplete.
                segments.push(Segment {
                    kind: SegmentKind::Escape,
                    start: index,
                    end: text.len(),
                });
                return segments;
            }
            Some(escape_end) => {
                segments.push(Segment {
                    kind: SegmentKind::Escape,
                    start: index,
                    end: escape_end,
                });
                index = escape_end;
                plain_from = escape_end;
            }
        }
    }
    if text.len() > plain_from {
        segments.push(Segment {
            kind: SegmentKind::Plain,
            start: plain_from,
            end: text.len(),
        });
    }
    segments
}

/// The escape-free view matching runs against, plus the map back to source
/// indices. `map[i]` is the index in `text` of projection character `i`.
fn project_plain_text(text: &[u16], segments: &[Segment]) -> (Vec<u16>, Vec<usize>) {
    let mut projection = Vec::new();
    let mut map = Vec::new();
    for segment in segments {
        if segment.kind != SegmentKind::Plain {
            continue;
        }
        for (offset, unit) in text[segment.start..segment.end].iter().enumerate() {
            projection.push(*unit);
            map.push(segment.start + offset);
        }
    }
    (projection, map)
}

#[derive(Debug, Clone)]
struct Match {
    start: usize,
    end: usize,
    shape: String,
    fingerprint: String,
    keep_marker: usize,
}

fn find_literal_matches(projection: &[u16], secrets: &[Secret]) -> Vec<Match> {
    let mut matches = Vec::new();
    for secret in secrets {
        let mut from = 0;
        while let Some(at) = index_of(projection, &secret.value, from) {
            matches.push(Match {
                start: at,
                end: at + secret.value.len(),
                shape: "known_value".to_owned(),
                fingerprint: secret.fingerprint.clone(),
                keep_marker: 0,
            });
            from = at + secret.value.len();
        }
    }
    matches
}

fn find_shape_matches(projection: &[u16]) -> Vec<Match> {
    let mut matches = Vec::new();
    for shape in SHAPES {
        let marker = units(shape.marker);
        let mut from = 0;
        while let Some(at) = index_of(projection, &marker, from) {
            let body_start = at + marker.len();
            let mut end = body_start;
            while end < projection.len() && is_token_character(shape.charset, projection[end]) {
                end += 1;
            }
            if end - body_start >= shape.min_token_length {
                matches.push(Match {
                    start: at,
                    end,
                    shape: shape.id.to_owned(),
                    fingerprint: fingerprint(&projection[at..end]),
                    // The marker stays visible; only the body is replaced.
                    keep_marker: marker.len(),
                });
            }
            from = body_start;
        }
    }
    matches
}

/// Merges overlapping matches so a span is replaced once.
///
/// A known VALUE that also matches a shape must be redacted WHOLE — keeping the
/// shape's marker there would publish the first characters of a credential
/// Codevalanche holds, which is precisely what enumeration exists to prevent. So
/// a merged range keeps a marker only when every match in it wanted to.
fn merge_matches(mut matches: Vec<Match>) -> Vec<Match> {
    if matches.is_empty() {
        return Vec::new();
    }
    matches.sort_by(|left, right| {
        left.start
            .cmp(&right.start)
            .then_with(|| right.end.cmp(&left.end))
    });
    let mut merged: Vec<Match> = vec![matches[0].clone()];
    for candidate in matches.into_iter().skip(1) {
        let last = merged.last_mut().expect("merged is never empty");
        if candidate.start <= last.end {
            last.end = last.end.max(candidate.end);
            if candidate.start <= last.start + last.keep_marker {
                last.keep_marker = 0;
            }
            if last.shape != candidate.shape {
                last.shape = "known_value".to_owned();
            }
        } else {
            merged.push(candidate);
        }
    }
    merged
}

/// OSC, DCS, SOS, PM and APC carry text between their control delimiters. That
/// payload is separate from the visible projection, but still reaches replay
/// and transcript consumers and must not bypass credential redaction.
fn find_escape_payload_matches(
    text: &[u16],
    segments: &[Segment],
    secrets: &[Secret],
) -> Vec<Match> {
    let mut matches = Vec::new();
    for segment in segments {
        if segment.kind != SegmentKind::Escape || segment.end - segment.start < 2 {
            continue;
        }
        if !matches!(text[segment.start + 1], 0x5d | 0x50 | 0x58 | 0x5e | 0x5f) {
            continue;
        }
        let start = segment.start + 2;
        let end = if text[segment.end - 1] == BEL {
            segment.end - 1
        } else if text[segment.end - 2..segment.end] == [ESC, u16::from(b'\\')] {
            segment.end - 2
        } else {
            segment.end
        };
        let payload = &text[start..end];
        let mut found = find_literal_matches(payload, secrets);
        found.extend(find_shape_matches(payload));
        for mut entry in merge_matches(found) {
            entry.start += start;
            entry.end += start;
            matches.push(entry);
        }
    }
    matches
}

/// Rewrites `text`, dropping the matched plain characters and re-emitting every
/// escape control byte untouched. String payload credentials are redacted too.
/// Only source indices at or after `emit_from` are
/// produced; everything before it has already been published and is present
/// solely as matching context.
///
/// The placeholder is emitted once per MATCH rather than once per redacted run,
/// so a credential a colouring tool split across three SGR sequences becomes one
/// placeholder with the colour changes intact.
fn rewrite_with_redactions(
    text: &[u16],
    segments: &[Segment],
    map: &[usize],
    matches: &[Match],
    escape_matches: &[Match],
    placeholder: &[u16],
    emit_from: usize,
) -> Vec<u16> {
    if matches.is_empty() && escape_matches.is_empty() {
        return text[emit_from.min(text.len())..].to_vec();
    }
    let mut redacted_source: BTreeMap<usize, usize> = BTreeMap::new();
    for (match_id, entry) in matches.iter().enumerate() {
        for index in (entry.start + entry.keep_marker)..entry.end {
            if let Some(source_index) = map.get(index) {
                redacted_source.insert(*source_index, match_id);
            }
        }
    }
    for (match_id, entry) in escape_matches.iter().enumerate() {
        for index in (entry.start + entry.keep_marker)..entry.end {
            redacted_source.insert(index, matches.len() + match_id);
        }
    }

    let mut output: Vec<u16> = Vec::new();
    let mut emitted_match_id: Option<usize> = None;
    for segment in segments {
        if segment.end <= emit_from {
            continue;
        }
        if segment.kind == SegmentKind::Escape
            && !escape_matches
                .iter()
                .any(|entry| entry.start < segment.end && entry.end > segment.start)
        {
            // An escape sequence is emitted whole or not at all; a half-emitted
            // one would leave xterm parsing the remainder as text.
            if segment.start >= emit_from {
                output.extend_from_slice(&text[segment.start..segment.end]);
            }
            continue;
        }
        let from = segment.start.max(emit_from);
        for (offset, unit) in text[from..segment.end].iter().enumerate() {
            let index = from + offset;
            match redacted_source.get(&index) {
                None => {
                    output.push(*unit);
                    emitted_match_id = None;
                }
                Some(match_id) if Some(*match_id) != emitted_match_id => {
                    output.extend_from_slice(placeholder);
                    emitted_match_id = Some(*match_id);
                }
                Some(_) => {}
            }
        }
    }
    output
}

/// Longest trailing run of `text` that could still turn into a secret once the
/// next chunk arrives. That run is withheld; everything before it is safe to
/// publish because no match can begin there and finish later.
fn compute_hold_back(text: &[u16], secrets: &[Secret]) -> usize {
    let segments = segment_text(text);
    let mut hold = segments
        .last()
        .filter(|segment| {
            segment.kind == SegmentKind::Escape
                && find_escape_sequence_end(text, segment.start).is_none()
        })
        .map_or(0, |segment| text.len() - segment.start);
    let (projection, map) = project_plain_text(text, &segments);
    let text_len = text.len();
    let text = projection.as_slice();
    let limit = text.len();
    let mut plain_hold = 0;

    // A value Codevalanche holds, arriving one character at a time.
    for secret in secrets {
        let max_partial = secret.value.len().saturating_sub(1).min(limit);
        let mut k = max_partial;
        while k >= MIN_HOLD_BACK_CHARS {
            if k <= plain_hold {
                break;
            }
            if ends_with(text, &secret.value[..k]) {
                plain_hold = k;
                break;
            }
            k -= 1;
        }
    }

    // A shape whose marker has arrived but whose body may still be growing, or a
    // marker that is itself only half here.
    for shape in SHAPES {
        let marker = units(shape.marker);
        let mut k = marker.len().saturating_sub(1).min(limit);
        while k >= MIN_MARKER_HOLD_BACK_CHARS {
            if ends_with(text, &marker[..k]) {
                if k > plain_hold {
                    plain_hold = k;
                }
                break;
            }
            k -= 1;
        }
        let mut search_from = text.len() as isize;
        while let Some(at) = last_index_of(text, &marker, search_from - 1) {
            let at_usize = at as usize;
            let mut end = at_usize + marker.len();
            while end < text.len() && is_token_character(shape.charset, text[end]) {
                end += 1;
            }
            if end == text.len() {
                let candidate = text.len() - at_usize;
                if candidate <= MAX_HOLD_BACK_CHARS && candidate > plain_hold {
                    plain_hold = candidate;
                }
            }
            search_from = at;
            if at == 0 {
                break;
            }
        }
    }

    if plain_hold > 0 {
        let mut boundary = text.len() - plain_hold;
        // A proper prefix can also be the suffix of a complete value. Never
        // cut that match in half before the rewrite gets a chance to mask it.
        for entry in merge_matches(find_literal_matches(text, secrets)) {
            if entry.start < boundary && boundary < entry.end {
                boundary = entry.start;
                break;
            }
        }
        hold = hold.max(text_len - map[boundary]);
    }
    hold
}

/// One redaction event. Law A4: shape, size and fingerprint. Never the value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactionEvent {
    pub shape: String,
    pub characters: usize,
    pub fingerprint: String,
}

struct TextOutcome {
    text: Vec<u16>,
    events: Vec<RedactionEvent>,
    redacted_characters: usize,
}

/// Stateless single-shot redaction. Used by the streaming path and directly by
/// anything holding a whole buffer.
fn redact_text(
    value: &[u16],
    secrets: &[Secret],
    placeholder: &[u16],
    emit_from: usize,
) -> TextOutcome {
    let emit_from = emit_from.min(value.len());
    if value.is_empty() {
        return TextOutcome {
            text: Vec::new(),
            events: Vec::new(),
            redacted_characters: 0,
        };
    }
    let segments = segment_text(value);
    let (projection, map) = project_plain_text(value, &segments);
    let mut all = find_literal_matches(&projection, secrets);
    all.extend(find_shape_matches(&projection));
    let merged = merge_matches(all);
    // A match lying wholly inside the already-published lookbehind is history:
    // it cannot be redacted now and reporting it again would double-count.
    let matches: Vec<Match> = merged
        .into_iter()
        .filter(|entry| match map.get(entry.end.saturating_sub(1)) {
            Some(last_source) => *last_source >= emit_from,
            None => false,
        })
        .collect();
    let escape_matches: Vec<Match> = find_escape_payload_matches(value, &segments, secrets)
        .into_iter()
        .filter(|entry| entry.end > emit_from)
        .collect();
    if matches.is_empty() && escape_matches.is_empty() {
        return TextOutcome {
            text: value[emit_from..].to_vec(),
            events: Vec::new(),
            redacted_characters: 0,
        };
    }
    let mut redacted_characters = 0;
    let events: Vec<RedactionEvent> = matches
        .iter()
        .chain(escape_matches.iter())
        .map(|entry| {
            let characters = entry.end - entry.start - entry.keep_marker;
            redacted_characters += characters;
            RedactionEvent {
                shape: entry.shape.clone(),
                characters,
                fingerprint: entry.fingerprint.clone(),
            }
        })
        .collect();
    TextOutcome {
        text: rewrite_with_redactions(
            value,
            &segments,
            &map,
            &matches,
            &escape_matches,
            placeholder,
            emit_from,
        ),
        events,
        redacted_characters,
    }
}

/// The streaming redactor. One per session.
pub struct SecretRedactor {
    secrets: Vec<Secret>,
    placeholder: Vec<u16>,
    /// Received but not yet published: might still become a secret.
    carry: Vec<u16>,
    /// The tail of what was already published, kept ONLY as matching context.
    ///
    /// Without it, a secret whose first characters slipped out below the
    /// hold-back floor could never be recognised afterwards: the next chunk
    /// starts mid-value and matches nothing. With it, the value is still found
    /// and the part not yet published is still suppressed — so the exposure is
    /// capped at the few characters that already left, instead of the whole key.
    /// Bounded, in-memory only, and never published or written anywhere.
    lookbehind: Vec<u16>,
    // Excessive escape padding is refused rather than publishing a secret prefix.
    unavailable: bool,
    pub redacted_spans: u64,
    pub redacted_characters: u64,
}

/// What one streaming call produced, mirroring the `.cjs` return shape.
#[derive(Debug, Clone, Default)]
pub struct StreamOutcome {
    pub text: String,
    pub events: Vec<RedactionEvent>,
    pub held_characters: usize,
}

impl SecretRedactor {
    pub fn new(secrets: Vec<Secret>) -> Self {
        let mut secrets: Vec<Secret> = secrets
            .into_iter()
            .filter(|secret| secret.value.len() >= MIN_SECRET_LENGTH)
            .collect();
        secrets.sort_by_key(|secret| std::cmp::Reverse(secret.value.len()));
        Self {
            secrets,
            placeholder: units(PLACEHOLDER),
            carry: Vec::new(),
            lookbehind: Vec::new(),
            unavailable: false,
            redacted_spans: 0,
            redacted_characters: 0,
        }
    }

    // Bound retained raw UTF-16, including escape bytes. A known value may be
    // longer than the generic shape window; escape overhead gets a finite budget.
    fn retention_budget(&self) -> usize {
        self.secrets
            .first()
            .map_or(MAX_HOLD_BACK_CHARS, |secret| {
                secret.value.len().max(MAX_HOLD_BACK_CHARS)
            })
            .saturating_mul(8)
    }

    fn retain_context(&mut self, text: &[u16]) {
        // Published context is never emitted again, so its escape bytes need
        // not be retained. Padding must not evict a short, published prefix.
        let (projection, _) = project_plain_text(text, &segment_text(text));
        let limit = self.retention_budget() / 8;
        self.lookbehind = projection[projection.len().saturating_sub(limit)..].to_vec();
    }

    /// Redacts one PTY chunk. Returns the text that may be published NOW;
    /// anything that might still be the head of a secret stays in the carry.
    pub fn redact_chunk(&mut self, chunk: &str) -> StreamOutcome {
        if self.unavailable {
            return StreamOutcome::default();
        }
        let incoming = units(chunk);
        if incoming.is_empty() {
            return StreamOutcome {
                text: String::new(),
                events: Vec::new(),
                held_characters: self.carry.len(),
            };
        }
        // Everything received and not yet published, prefixed by the already
        // published tail so a match can be recognised across the boundary.
        let mut region = self.carry.clone();
        region.extend_from_slice(&incoming);
        let mut match_text = self.lookbehind.clone();
        match_text.extend_from_slice(&region);
        let emit_from = self.lookbehind.len();

        // The hold may only withhold units that have NOT been published.
        // Clamping to the region length is what stops the lookbehind being
        // "un-published".
        let hold_back = compute_hold_back(&match_text, &self.secrets).min(region.len());
        if hold_back > self.retention_budget() {
            self.unavailable = true;
            self.carry.clear();
            self.lookbehind.clear();
            return StreamOutcome::default();
        }
        let processed_end = match_text.len() - hold_back;
        let processed = match_text[..processed_end].to_vec();
        self.carry = match_text[processed_end..].to_vec();

        let outcome = redact_text(&processed, &self.secrets, &self.placeholder, emit_from);
        self.redacted_spans += outcome.events.len() as u64;
        self.redacted_characters += outcome.redacted_characters as u64;
        self.retain_context(&processed);

        StreamOutcome {
            text: text_of(&outcome.text),
            events: outcome.events,
            held_characters: self.carry.len(),
        }
    }

    /// Publishes whatever is still held. Called when a session ends: the last
    /// line of a transcript must not be swallowed by a hold that will never be
    /// resolved. The drained text is still redacted — a hold that is released is
    /// not a hold that is forgiven.
    pub fn drain_held(&mut self) -> StreamOutcome {
        if self.carry.is_empty() {
            return StreamOutcome::default();
        }
        let mut match_text = self.lookbehind.clone();
        match_text.extend_from_slice(&self.carry);
        let emit_from = self.lookbehind.len();
        self.carry = Vec::new();
        self.retain_context(&match_text);
        let outcome = redact_text(&match_text, &self.secrets, &self.placeholder, emit_from);
        self.redacted_spans += outcome.events.len() as u64;
        self.redacted_characters += outcome.redacted_characters as u64;
        StreamOutcome {
            text: text_of(&outcome.text),
            events: outcome.events,
            held_characters: 0,
        }
    }
}

/// The production factory: enumerate what Codevalanche holds ONCE, then build a
/// fresh streaming state per session.
///
/// Enumeration happens at registration, from the environment the shell itself
/// is running in — the same environment `pty_env` is about to refuse to hand a
/// shell. The per-session state must be fresh because the carry and lookbehind
/// belong to ONE byte stream; sharing them across terminals would splice one
/// shell's tail onto another's head.
pub fn production_redactor_factory() -> super::pty::RedactorFactory {
    let secrets = collect_secret_values(&super::pty_env::current_environment());
    std::sync::Arc::new(move || Box::new(SecretRedactor::new(secrets.clone())))
}

impl Redactor for SecretRedactor {
    fn redact(&mut self, chunk: &str) -> Result<RedactedChunk, RedactionUnavailable> {
        let outcome = self.redact_chunk(chunk);
        if self.unavailable {
            return Err(RedactionUnavailable);
        }
        Ok(RedactedChunk {
            text: outcome.text,
            redacted_spans: outcome.events.len() as u64,
        })
    }

    fn drain(&mut self) -> Result<RedactedChunk, RedactionUnavailable> {
        if self.unavailable {
            return Err(RedactionUnavailable);
        }
        let outcome = self.drain_held();
        Ok(RedactedChunk {
            text: outcome.text,
            redacted_spans: outcome.events.len() as u64,
        })
    }
}

#[cfg(test)]
#[path = "pty_redaction_tests.rs"]
mod tests;

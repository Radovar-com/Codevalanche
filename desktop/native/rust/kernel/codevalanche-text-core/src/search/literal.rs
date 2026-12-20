//! Exact byte-sequence search, plus the two tolerances patch anchoring needs.
//!
//! The algorithm is Boyer-Moore-Horspool with a 256-entry bad-character table,
//! written here rather than borrowed, for two reasons. The first is the crate
//! rule: no third-party algorithm dependencies. The second is accountability —
//! every scan reports [`crate::search::Scan::steps`], the number of byte
//! comparisons and table consultations it actually performed, so a test can
//! prove the matcher skipped instead of merely asserting that it found the
//! right answer. A search that is quietly quadratic passes every correctness
//! test ever written for it.
//!
//! Literal search never reports [`crate::search::MatchTermination::StepBudgetReached`]:
//! its work is bounded by the document, which was already checked against
//! [`TextLimits::max_document_bytes`], so the only early stop it can hit is the
//! match cap. The step count is reported anyway, because a bound nobody can
//! observe is a bound nobody can defend.
//!
//! ## Why byte search is safe on UTF-8
//!
//! UTF-8 is self-synchronizing: lead bytes (`0x00..=0x7F`, `0xC2..=0xF4`) and
//! continuation bytes (`0x80..=0xBF`) are disjoint sets. A valid UTF-8 needle
//! therefore cannot begin inside a multi-byte character of a valid UTF-8
//! haystack, so a raw byte match always lands on character boundaries. ASCII
//! case folding does not disturb this: it only rewrites `0x41..=0x5A`, which
//! never appear inside a multi-byte sequence. Every returned span is still
//! re-checked against [`str::is_char_boundary`] before it is handed back,
//! because a span that straddles a codepoint is a panic waiting in whichever
//! module slices with it.

use serde::{Deserialize, Serialize};

use crate::error::{TextError, TextResult};
use crate::limits::TextLimits;
use crate::search::{Match, MatchTermination, Scan};
use crate::span::ByteSpan;

#[path = "literal_scan.rs"]
mod scanner;

/// How a comparison treats letter case.
///
/// Folding stops at ASCII deliberately. Correct Unicode case folding needs
/// tables this crate refuses to vendor, and a half-Unicode fold is worse than
/// none: it would make `İ` and `i` compare equal on one build and not another
/// as the tables drift. Callers that need Turkish or Greek casing must
/// normalize before they search.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchCase {
    /// Bytes must be identical. The only mode a hash or a patch application
    /// may use, because it is the only one where the match is the text.
    Sensitive,
    /// `A..=Z` compares equal to `a..=z`; every byte above `0x7F` is compared
    /// unchanged.
    AsciiInsensitive,
}

/// The knobs a caller turns when an exact match is too strict to be useful.
///
/// Defaults are the strict end of every axis: exact case, exact whitespace, no
/// cap, no line-anchoring. A tolerance that is on by default is a tolerance
/// nobody audited.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchOptions {
    /// Case handling for the comparison.
    pub case: MatchCase,
    /// When set, any run of whitespace in the needle matches any run of
    /// whitespace in the haystack, so a needle written with one space still
    /// anchors against text that was reformatted with two, or with a tab, or
    /// with a line break. The returned span always addresses the real bytes of
    /// the haystack, never the normalized shape the comparison used.
    pub ignore_whitespace_runs: bool,
    /// Stop after this many matches. Combined with
    /// [`TextLimits::max_matches`]; the smaller of the two wins.
    pub max_matches: usize,
    /// Require the match to begin at a line start and end at a line end. This
    /// is what "replace this whole line" needs so that a needle occurring as a
    /// substring of a longer line is not mistaken for the line itself.
    pub whole_line: bool,
    /// Require both sides of the match to be outside the product's ASCII word
    /// class (`[A-Za-z0-9_]`). Non-ASCII bytes are deliberately boundaries.
    pub whole_word: bool,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            case: MatchCase::Sensitive,
            ignore_whitespace_runs: false,
            max_matches: usize::MAX,
            whole_line: false,
            whole_word: false,
        }
    }
}

/// The leftmost exact occurrence of `needle`, or `None` when there is none.
///
/// An empty needle yields `None` rather than a zero-width match at offset 0.
/// Every caller of this module is asking "where do I splice"; answering "at
/// position 0, and also everywhere else" turns a no-op into an edit.
pub fn find_first(haystack: &str, needle: &str) -> Option<Match> {
    if needle.is_empty() {
        return None;
    }
    let pattern = Horspool::new(needle.as_bytes(), false);
    let mut steps = 0usize;
    let mut from = 0usize;
    while let Some(start) = pattern.find_forward(haystack.as_bytes(), from, &mut steps) {
        let end = start + needle.len();
        if boundaries_ok(haystack, start, end) {
            return Some(Match::at(ByteSpan::new(start, end)));
        }
        from = start + 1;
    }
    None
}

/// The rightmost exact occurrence of `needle`, found by scanning right to left
/// with a mirrored bad-character table rather than by enumerating every match.
///
/// This is not `find_all(..).matches.last()`: `find_all` skips past each match
/// it reports, so on self-overlapping needles (`aa` in `aaa`) the last
/// non-overlapping match and the rightmost occurrence are different answers.
/// This function returns the rightmost occurrence.
pub fn find_last(haystack: &str, needle: &str) -> Option<Match> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    let pattern = Horspool::new(needle.as_bytes(), false);
    let table = reverse_shift_table(&pattern.needle);
    let mut steps = 0usize;
    let mut ceiling = haystack.len() - needle.len();
    loop {
        let start = pattern.find_backward(haystack.as_bytes(), &table, ceiling, &mut steps)?;
        let end = start + needle.len();
        if boundaries_ok(haystack, start, end) {
            return Some(Match::at(ByteSpan::new(start, end)));
        }
        ceiling = start.checked_sub(1)?;
    }
}

/// Every non-overlapping exact occurrence of `needle`, under the default
/// tolerances.
///
/// Overlap is resolved by resuming at the end of each match: `aa` in `aaaa`
/// reports two matches, not three. Reporting overlapping matches would make
/// "replace all" produce output that depends on which match a caller applied
/// first, which is not an answer a mutation kernel can use.
pub fn find_all(haystack: &str, needle: &str, limits: &TextLimits) -> TextResult<Scan> {
    find_all_with(haystack, needle, &SearchOptions::default(), limits)
}

/// Every non-overlapping occurrence of `needle` under `options`.
///
/// Reaching the match cap is a termination, not an error: a capped scan is a
/// legitimate, complete-as-far-as-it-goes answer, and the caller can see it was
/// capped from [`Scan::termination`]. An error here would throw away the
/// matches that were found, which is strictly less information.
pub fn find_all_with(
    haystack: &str,
    needle: &str,
    options: &SearchOptions,
    limits: &TextLimits,
) -> TextResult<Scan> {
    find_all_with_filter(haystack, needle, options, limits, |_| true)
}

/// Filters candidate spans before collecting up to the existing accepted-match cap.
/// Cursor advancement and document/work bounds are shared with ordinary search.
pub fn find_all_with_filter(
    haystack: &str,
    needle: &str,
    options: &SearchOptions,
    limits: &TextLimits,
    accept: impl FnMut(ByteSpan) -> bool,
) -> TextResult<Scan> {
    let outcome = scanner::scan(haystack, needle, options, limits, true, accept)?;
    Ok(Scan { matches: outcome.matches, termination: outcome.termination, steps: outcome.steps })
}

/// How many non-overlapping occurrences of `needle` the haystack holds.
///
/// This refuses with [`crate::TextErrorCode::LimitExceeded`] when the count
/// would exceed [`TextLimits::max_matches`], because a `usize` has nowhere to
/// record that it was truncated. A caller that wants a capped answer asks for
/// the [`Scan`] and reads its termination.
pub fn count_occurrences(haystack: &str, needle: &str, limits: &TextLimits) -> TextResult<usize> {
    let options = SearchOptions::default();
    let outcome = scanner::scan(haystack, needle, &options, limits, false, |_| true)?;
    match outcome.termination {
        MatchTermination::Exhausted => Ok(outcome.count),
        _ => Err(TextError::limit_exceeded(format!(
            "more than {} occurrences of a {}-byte needle; use find_all to get a capped scan",
            outcome.count,
            needle.len()
        ))),
    }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/// Whether a span is bounded by JavaScript's `/[A-Za-z0-9_]/` word class.
///
/// This is public because callers that parity-fold before searching must first
/// restore the match span to the original subject, then ask this function to
/// judge the original neighbors. Any UTF-8 byte belonging to a non-ASCII
/// character is deliberately a boundary, matching the incumbent exactly.
pub fn is_whole_word(haystack: &str, start: usize, end: usize) -> bool {
    let bytes = haystack.as_bytes();
    (start == 0 || !bytes.get(start - 1).is_some_and(|byte| is_word_byte(*byte)))
        && !bytes.get(end).is_some_and(|byte| is_word_byte(*byte))
}

const fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// The two match strategies, behind one `next_match` so the cap, the
/// whole-line filter, and the boundary re-check are written once.
enum Engine<'a> {
    Plain(Horspool),
    Tolerant(Tolerant<'a>),
}

impl Engine<'_> {
    fn next_match(&self, haystack: &str, from: usize, steps: &mut usize) -> Option<(usize, usize)> {
        match self {
            Self::Plain(pattern) => {
                let start = pattern.find_forward(haystack.as_bytes(), from, steps)?;
                Some((start, start + pattern.needle.len()))
            }
            Self::Tolerant(tolerant) => tolerant.next_match(haystack, from, steps),
        }
    }
}

/// A compiled Boyer-Moore-Horspool needle: the (possibly case-folded) pattern
/// bytes and the bad-character shift table derived from them.
struct Horspool {
    needle: Vec<u8>,
    shift: [usize; 256],
    insensitive: bool,
}

impl Horspool {
    fn new(needle: &[u8], insensitive: bool) -> Self {
        let folded: Vec<u8> = if insensitive {
            needle.iter().map(|b| b.to_ascii_lowercase()).collect()
        } else {
            needle.to_vec()
        };
        let m = folded.len();
        // Default shift is the whole needle length: a byte that appears
        // nowhere in the needle lets the window jump clear of the window.
        let mut shift = [m.max(1); 256];
        if m > 1 {
            for (j, &b) in folded.iter().take(m - 1).enumerate() {
                shift[b as usize] = m - 1 - j;
            }
        }
        Self { needle: folded, shift, insensitive }
    }

    #[inline]
    fn fold(&self, b: u8) -> u8 {
        if self.insensitive {
            b.to_ascii_lowercase()
        } else {
            b
        }
    }

    /// The leftmost alignment at or after `from` whose window equals the
    /// needle. Comparison runs right to left, which is what makes the
    /// bad-character shift legal.
    fn find_forward(&self, haystack: &[u8], from: usize, steps: &mut usize) -> Option<usize> {
        let m = self.needle.len();
        let n = haystack.len();
        if m == 0 || m > n {
            return None;
        }
        let mut i = from;
        while i + m <= n {
            let mut j = m;
            while j > 0 {
                *steps += 1;
                if self.fold(haystack[i + j - 1]) != self.needle[j - 1] {
                    break;
                }
                j -= 1;
            }
            if j == 0 {
                return Some(i);
            }
            *steps += 1;
            i += self.shift[self.fold(haystack[i + m - 1]) as usize];
        }
        None
    }

    /// The rightmost alignment at or before `ceiling`. Comparison runs left to
    /// right and the shift consults the mirrored table, so the scan skips
    /// leftward by the same logic that makes the forward scan sublinear.
    fn find_backward(
        &self,
        haystack: &[u8],
        table: &[usize; 256],
        ceiling: usize,
        steps: &mut usize,
    ) -> Option<usize> {
        let m = self.needle.len();
        let n = haystack.len();
        if m == 0 || m > n {
            return None;
        }
        let mut i = ceiling.min(n - m);
        loop {
            let mut j = 0usize;
            while j < m {
                *steps += 1;
                if self.fold(haystack[i + j]) != self.needle[j] {
                    break;
                }
                j += 1;
            }
            if j == m {
                return Some(i);
            }
            *steps += 1;
            let jump = table[self.fold(haystack[i]) as usize];
            if i < jump {
                return None;
            }
            i -= jump;
        }
    }
}

/// The mirror of the Horspool table: for each byte, the smallest `j >= 1` with
/// `needle[j] == byte`, defaulting to the needle length.
///
/// Shifting left by that amount realigns the needle so the byte that just
/// failed at the window's left edge sits under a position that could accept
/// it. Every entry is at least 1, which is what guarantees the backward loop
/// terminates.
fn reverse_shift_table(needle: &[u8]) -> [usize; 256] {
    let m = needle.len();
    let mut table = [m.max(1); 256];
    for j in (1..m).rev() {
        table[needle[j] as usize] = j;
    }
    table
}

/// One piece of a whitespace-tolerant needle.
enum Tok<'a> {
    /// A run of non-whitespace characters, compared byte for byte.
    Lit(&'a str),
    /// A run of whitespace in the needle, which matches any run of one or more
    /// whitespace characters in the haystack.
    Ws,
}

/// A needle split into literal chunks and whitespace runs, with the first
/// literal chunk compiled for Horspool so the tolerant scan still skips.
struct Tolerant<'a> {
    toks: Vec<Tok<'a>>,
    /// Index of the first `Lit` token, and the position the anchor search
    /// reports. `None` when the needle is nothing but whitespace.
    anchor: Option<Horspool>,
    anchor_idx: usize,
    insensitive: bool,
}

impl<'a> Tolerant<'a> {
    fn new(needle: &'a str, insensitive: bool) -> Self {
        let toks = tokenize(needle);
        // The first literal is the anchor rather than the longest one: anchor
        // order then equals match order, so the scan stays leftmost-first
        // without a sort. A longer anchor would skip further but would need a
        // backward re-verification pass whose leftmost semantics are much
        // harder to state.
        let anchor_idx = toks.iter().position(|t| matches!(t, Tok::Lit(_))).unwrap_or(0);
        let anchor = match toks.get(anchor_idx) {
            Some(Tok::Lit(lit)) => Some(Horspool::new(lit.as_bytes(), insensitive)),
            _ => None,
        };
        Self { toks, anchor, anchor_idx, insensitive }
    }

    #[inline]
    fn fold(&self, b: u8) -> u8 {
        if self.insensitive {
            b.to_ascii_lowercase()
        } else {
            b
        }
    }

    fn next_match(&self, haystack: &str, from: usize, steps: &mut usize) -> Option<(usize, usize)> {
        let Some(anchor) = self.anchor.as_ref() else {
            // The needle is one whitespace run, so any whitespace run matches.
            let mut i = from;
            while i < haystack.len() {
                let ch = haystack[i..].chars().next()?;
                *steps += 1;
                if ch.is_whitespace() {
                    return Some((i, ws_run_end(haystack, i, steps)));
                }
                i += ch.len_utf8();
            }
            return None;
        };

        let mut search_from = from;
        loop {
            let hit = anchor.find_forward(haystack.as_bytes(), search_from, steps)?;
            let after = hit + anchor.needle.len();
            let start = if self.anchor_idx == 0 {
                hit
            } else {
                // The needle opens with whitespace, so the match opens with the
                // haystack's whitespace run — bounded below by `from` so a scan
                // never reaches back into the previous match.
                let run_start = ws_run_start(haystack, hit, from, steps);
                if run_start == hit {
                    search_from = hit + 1;
                    continue;
                }
                run_start
            };
            if let Some(end) = self.verify(haystack, after, steps) {
                return Some((start, end));
            }
            search_from = hit + 1;
        }
    }

    /// Matches the tokens after the anchor, returning the end offset.
    ///
    /// Whitespace runs are consumed greedily and never backtracked: a literal
    /// token by construction begins with a non-whitespace character, so the
    /// longest run is the only run that can lead to a match. That is what keeps
    /// the tolerant matcher linear instead of exponential.
    fn verify(&self, haystack: &str, mut pos: usize, steps: &mut usize) -> Option<usize> {
        for tok in &self.toks[self.anchor_idx + 1..] {
            match tok {
                Tok::Ws => {
                    let end = ws_run_end(haystack, pos, steps);
                    if end == pos {
                        return None;
                    }
                    pos = end;
                }
                Tok::Lit(lit) => {
                    let end = pos.checked_add(lit.len())?;
                    if end > haystack.len() {
                        return None;
                    }
                    for (a, b) in haystack.as_bytes()[pos..end].iter().zip(lit.as_bytes()) {
                        *steps += 1;
                        if self.fold(*a) != self.fold(*b) {
                            return None;
                        }
                    }
                    pos = end;
                }
            }
        }
        Some(pos)
    }
}

/// Splits a needle into alternating whitespace and non-whitespace runs.
///
/// Whitespace is [`char::is_whitespace`], the Unicode `White_Space` property,
/// so a no-break space is equivalent to a plain space. That is deliberate for
/// re-indentation tolerance: text that survived a round trip through an editor
/// or a clipboard often comes back with a different flavour of space, and a
/// patch anchor that fails for that reason is a false negative the user cannot
/// diagnose.
fn tokenize(needle: &str) -> Vec<Tok<'_>> {
    let mut out = Vec::new();
    let mut run_start = 0usize;
    let mut run_ws: Option<bool> = None;
    for (idx, ch) in needle.char_indices() {
        let is_ws = ch.is_whitespace();
        match run_ws {
            None => {
                run_ws = Some(is_ws);
                run_start = idx;
            }
            Some(prev) if prev != is_ws => {
                out.push(run_tok(needle, run_start, idx, prev));
                run_ws = Some(is_ws);
                run_start = idx;
            }
            _ => {}
        }
    }
    if let Some(prev) = run_ws {
        out.push(run_tok(needle, run_start, needle.len(), prev));
    }
    out
}

fn run_tok(needle: &str, start: usize, end: usize, is_ws: bool) -> Tok<'_> {
    if is_ws {
        Tok::Ws
    } else {
        Tok::Lit(&needle[start..end])
    }
}

/// The end of the whitespace run starting at `from`, or `from` itself when the
/// character there is not whitespace.
fn ws_run_end(haystack: &str, from: usize, steps: &mut usize) -> usize {
    let mut end = from;
    for (offset, ch) in haystack[from..].char_indices() {
        *steps += 1;
        if !ch.is_whitespace() {
            break;
        }
        end = from + offset + ch.len_utf8();
    }
    end
}

/// The start of the whitespace run ending at `upto`, never reaching below
/// `floor`.
fn ws_run_start(haystack: &str, upto: usize, floor: usize, steps: &mut usize) -> usize {
    let mut start = upto;
    for (offset, ch) in haystack[floor..upto].char_indices().rev() {
        *steps += 1;
        if !ch.is_whitespace() {
            break;
        }
        start = floor + offset;
    }
    start
}

/// True when `at` begins a line.
///
/// The `\r` arm exists for CRLF: the byte after a `\r` is a line start only
/// when it is not the `\n` that completes the terminator, otherwise a
/// whole-line match would be allowed to begin halfway through a line ending.
fn is_line_start(bytes: &[u8], at: usize) -> bool {
    if at == 0 {
        return true;
    }
    match bytes[at - 1] {
        b'\n' => true,
        b'\r' => bytes.get(at) != Some(&b'\n'),
        _ => false,
    }
}

/// True when `at` ends a line: end of document, or the first byte of a `\n`,
/// `\r`, or `\r\n` terminator. A position sitting on the `\n` of a `\r\n` is
/// not a line end, because reaching it means the match swallowed the `\r`.
fn is_line_end(bytes: &[u8], at: usize) -> bool {
    if at == bytes.len() {
        return true;
    }
    match bytes[at] {
        b'\r' => true,
        b'\n' => at == 0 || bytes[at - 1] != b'\r',
        _ => false,
    }
}

/// Belt-and-braces guard: byte search on valid UTF-8 cannot produce a
/// mid-codepoint span, and this crate still refuses to emit one if it ever did.
fn boundaries_ok(haystack: &str, start: usize, end: usize) -> bool {
    end <= haystack.len()
        && start <= end
        && haystack.is_char_boundary(start)
        && haystack.is_char_boundary(end)
}

/// The next character boundary strictly after `from`, saturating at the end of
/// the haystack so a rejected candidate always advances the scan.
fn next_boundary(haystack: &str, from: usize) -> usize {
    let mut i = from.saturating_add(1);
    while i < haystack.len() && !haystack.is_char_boundary(i) {
        i += 1;
    }
    i.min(haystack.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn span_of(m: &Match) -> (usize, usize) {
        (m.span.start, m.span.end)
    }

    fn spans(scan: &Scan) -> Vec<(usize, usize)> {
        scan.matches.iter().map(span_of).collect()
    }

    fn insensitive() -> SearchOptions {
        SearchOptions { case: MatchCase::AsciiInsensitive, ..SearchOptions::default() }
    }

    fn tolerant() -> SearchOptions {
        SearchOptions { ignore_whitespace_runs: true, ..SearchOptions::default() }
    }

    // -- find_first / find_last ---------------------------------------------

    #[test]
    fn finds_leftmost_occurrence() {
        let m = find_first("the quick brown fox", "quick").unwrap();
        assert_eq!(span_of(&m), (4, 9));
        assert_eq!(m.text("the quick brown fox"), Some("quick"));
        assert_eq!(m.groups, vec![Some(ByteSpan::new(4, 9))]);
    }

    #[test]
    fn finds_at_document_edges() {
        assert_eq!(span_of(&find_first("abc", "a").unwrap()), (0, 1));
        assert_eq!(span_of(&find_first("abc", "c").unwrap()), (2, 3));
        assert_eq!(span_of(&find_first("abc", "abc").unwrap()), (0, 3));
    }

    #[test]
    fn missing_needle_is_none() {
        assert!(find_first("abcdef", "gh").is_none());
        assert!(find_last("abcdef", "gh").is_none());
    }

    #[test]
    fn needle_longer_than_haystack_is_none() {
        assert!(find_first("ab", "abcdef").is_none());
        assert!(find_last("ab", "abcdef").is_none());
    }

    #[test]
    fn empty_inputs_never_match() {
        assert!(find_first("abc", "").is_none());
        assert!(find_last("abc", "").is_none());
        assert!(find_first("", "abc").is_none());
        assert!(find_last("", "abc").is_none());
        assert!(find_first("", "").is_none());
    }

    #[test]
    fn find_last_returns_rightmost_even_when_overlapping() {
        // Non-overlapping enumeration would report [0, 2); the rightmost
        // occurrence is [2, 4).
        assert_eq!(span_of(&find_last("aaaa", "aaa").unwrap()), (1, 4));
        assert_eq!(span_of(&find_last("abcabcabc", "abc").unwrap()), (6, 9));
        assert_eq!(span_of(&find_last("abcabcabc", "a").unwrap()), (6, 7));
    }

    #[test]
    fn find_last_handles_single_and_full_width_needles() {
        assert_eq!(span_of(&find_last("xyz", "xyz").unwrap()), (0, 3));
        assert_eq!(span_of(&find_last("zzz", "z").unwrap()), (2, 3));
    }

    // -- find_all ------------------------------------------------------------

    #[test]
    fn matches_do_not_overlap() {
        let scan = find_all("aaaa", "aa", &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(0, 2), (2, 4)]);
        assert!(scan.is_complete());
        assert_eq!(scan.len(), 2);
    }

    #[test]
    fn empty_needle_is_exhausted_not_a_match_per_position() {
        let scan = find_all("abc", "", &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
        assert_eq!(scan.termination, MatchTermination::Exhausted);
        assert_eq!(scan.steps, 0);
    }

    #[test]
    fn empty_haystack_is_exhausted() {
        let scan = find_all("", "needle", &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
        assert!(scan.is_complete());
    }

    #[test]
    fn every_reported_span_is_sliceable() {
        let haystack = "αβγ ok δεζ ok 🙂 ok naïve ok";
        let scan = find_all(haystack, "ok", &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 4);
        for m in &scan.matches {
            assert_eq!(m.text(haystack), Some("ok"));
        }
    }

    // -- Unicode -------------------------------------------------------------

    #[test]
    fn multibyte_needle_never_matches_inside_a_codepoint() {
        // '©' is C2 A9 and '₩' is E2 82 A9: the trailing A9 byte is shared. A
        // matcher that ignored UTF-8 structure would report a hit inside '₩'.
        let haystack = "₩₩₩";
        assert!(find_first(haystack, "©").is_none());
        assert!(find_last(haystack, "©").is_none());
        let scan = find_all(haystack, "©", &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
    }

    #[test]
    fn combining_marks_are_compared_as_written() {
        let composed = "e\u{301}dit"; // e + COMBINING ACUTE
        assert!(find_first(composed, "é").is_none(), "NFC needle must not match NFD text");
        let m = find_first(composed, "e\u{301}").unwrap();
        assert_eq!(span_of(&m), (0, 3));
        assert_eq!(m.text(composed), Some("e\u{301}"));
    }

    #[test]
    fn emoji_and_zwj_sequences_match_whole() {
        let haystack = "team: 👩‍💻 and 🧑‍🚀 ship";
        let m = find_first(haystack, "👩‍💻").unwrap();
        assert_eq!(m.text(haystack), Some("👩‍💻"));
        // The astronaut is a different ZWJ sequence and must not be found by
        // the developer's needle.
        assert_eq!(find_all(haystack, "👩‍💻", &TextLimits::DEFAULT).unwrap().len(), 1);
    }

    #[test]
    fn multibyte_spans_land_on_boundaries() {
        let haystack = "日本語のテキストと日本語";
        let scan = find_all(haystack, "日本語", &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 2);
        for m in &scan.matches {
            assert!(haystack.is_char_boundary(m.span.start));
            assert!(haystack.is_char_boundary(m.span.end));
            assert_eq!(m.text(haystack), Some("日本語"));
        }
    }

    // -- case folding --------------------------------------------------------

    #[test]
    fn ascii_case_insensitive_matches_both_cases() {
        let scan =
            find_all_with("Hello HELLO hello", "hello", &insensitive(), &TextLimits::DEFAULT)
                .unwrap();
        assert_eq!(spans(&scan), vec![(0, 5), (6, 11), (12, 17)]);
    }

    #[test]
    fn case_folding_stops_at_ascii() {
        let scan =
            find_all_with("ÉCOLE école", "école", &insensitive(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        assert_eq!(scan.matches[0].text("ÉCOLE école"), Some("école"));
    }

    #[test]
    fn case_insensitive_shift_table_still_skips() {
        let haystack = "AbCdEfGh".repeat(64);
        let scan =
            find_all_with(&haystack, "zzzzzzzz", &insensitive(), &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
        assert!(scan.steps < haystack.len(), "steps {} vs {}", scan.steps, haystack.len());
    }

    // -- whitespace tolerance -------------------------------------------------

    #[test]
    fn one_space_needle_finds_a_wider_gap() {
        let haystack = "let  x   =    1;";
        let scan = find_all_with(haystack, "x = 1", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        // The span addresses the real bytes, not the normalized shape.
        assert_eq!(scan.matches[0].text(haystack), Some("x   =    1"));
    }

    #[test]
    fn tolerant_needle_crosses_line_breaks_and_tabs() {
        let haystack = "fn main()\n\t{\n}";
        let scan = find_all_with(haystack, "main() {", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        assert_eq!(scan.matches[0].text(haystack), Some("main()\n\t{"));
    }

    #[test]
    fn tolerant_needle_with_leading_whitespace_absorbs_the_run() {
        let haystack = "value:     42";
        let scan = find_all_with(haystack, " 42", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(6, 13)]);
        assert_eq!(scan.matches[0].text(haystack), Some("     42"));
    }

    #[test]
    fn tolerant_needle_with_leading_whitespace_requires_a_run() {
        // No whitespace before "42", so the leading-run token cannot match.
        let scan = find_all_with("v:42", " 42", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
    }

    #[test]
    fn tolerant_needle_with_trailing_whitespace_requires_a_run() {
        let haystack = "end  .";
        let scan = find_all_with(haystack, "end ", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.matches[0].text(haystack), Some("end  "));
        assert!(find_all_with("end.", "end ", &tolerant(), &TextLimits::DEFAULT)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn all_whitespace_needle_matches_any_run() {
        let haystack = "a \t\n b";
        let scan = find_all_with(haystack, " ", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(1, 5)]);
        assert_eq!(scan.matches[0].text(haystack), Some(" \t\n "));
    }

    #[test]
    fn tolerant_treats_no_break_space_as_whitespace() {
        let haystack = "a\u{a0}b";
        let scan = find_all_with(haystack, "a b", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        assert_eq!(scan.matches[0].text(haystack), Some("a\u{a0}b"));
        // The strict matcher must still refuse it.
        assert!(find_first(haystack, "a b").is_none());
    }

    #[test]
    fn tolerant_matches_stay_non_overlapping() {
        let haystack = "a b a b a b";
        let scan = find_all_with(haystack, "b a", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(2, 5), (6, 9)]);
    }

    #[test]
    fn tolerant_and_case_insensitive_compose() {
        let options = SearchOptions {
            case: MatchCase::AsciiInsensitive,
            ignore_whitespace_runs: true,
            ..SearchOptions::default()
        };
        let haystack = "IF   (X)";
        let scan = find_all_with(haystack, "if (x)", &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        assert_eq!(scan.matches[0].text(haystack), Some("IF   (X)"));
    }

    #[test]
    fn tolerant_span_lands_on_boundaries_with_multibyte_text() {
        let haystack = "日本語  テキスト";
        let scan = find_all_with(haystack, "語 テ", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        assert_eq!(scan.matches[0].text(haystack), Some("語  テ"));
    }

    // -- whole line ----------------------------------------------------------

    #[test]
    fn whole_line_rejects_substring_hits() {
        let haystack = "prefix target\ntarget\ntarget suffix\n";
        let options = SearchOptions { whole_line: true, ..SearchOptions::default() };
        let scan = find_all_with(haystack, "target", &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(14, 20)]);
    }

    #[test]
    fn whole_line_handles_crlf() {
        let haystack = "one\r\ntarget\r\nthree";
        let options = SearchOptions { whole_line: true, ..SearchOptions::default() };
        let scan = find_all_with(haystack, "target", &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(5, 11)]);
        // A needle that swallows the CR is not a whole line: it ends inside the
        // terminator.
        let scan = find_all_with(haystack, "target\r", &options, &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
    }

    #[test]
    fn whole_line_matches_first_and_last_line_without_terminators() {
        let options = SearchOptions { whole_line: true, ..SearchOptions::default() };
        let scan = find_all_with("only", "only", &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(0, 4)]);
        let scan = find_all_with("a\nonly", "only", &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(2, 6)]);
    }

    #[test]
    fn whole_line_off_by_one_on_empty_lines() {
        // The needle is one character; only the standalone "x" line qualifies.
        let haystack = "\nx\n\nxx\n";
        let options = SearchOptions { whole_line: true, ..SearchOptions::default() };
        let scan = find_all_with(haystack, "x", &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(spans(&scan), vec![(1, 2)]);
    }

    #[test]
    fn whole_line_composes_with_tolerance() {
        let haystack = "a\n  let  x = 1;\nb";
        let options = SearchOptions {
            ignore_whitespace_runs: true,
            whole_line: true,
            ..SearchOptions::default()
        };
        // The leading run of the needle would happily reach back over the
        // preceding newline; the whole-line filter rejects that candidate and
        // the scan retries with a floor one character further right.
        let scan = find_all_with(haystack, " let x = 1;", &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        assert_eq!(scan.matches[0].text(haystack), Some("  let  x = 1;"));
    }

    #[test]
    fn whole_word_uses_ascii_word_boundaries_before_applying_the_cap() {
        // The product's word definition deliberately excludes non-ASCII letters:
        // `é` is a boundary, but `_` is not.  The cap must be applied after the
        // rejected `x` in `xid`, or the truthful later match disappears.
        let options =
            SearchOptions { whole_word: true, max_matches: 1, ..SearchOptions::default() };
        let scan = find_all_with("xid id\u{e9}id _id", "id", &options, &TextLimits::DEFAULT)
            .expect("scan");
        assert_eq!(spans(&scan), vec![(4, 6)]);
        assert_eq!(scan.termination, MatchTermination::MatchCapReached);
    }

    #[test]
    fn tolerant_trailing_run_swallows_the_line_terminator() {
        // A whitespace run is a whitespace run: `\n` is in it. This is the
        // reason a trailing-space needle plus `whole_line` finds nothing on a
        // line with trailing spaces, and it is deliberate.
        let haystack = "one \ntwo";
        let scan = find_all_with(haystack, "one ", &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.matches[0].text(haystack), Some("one \n"));
    }

    // -- limits --------------------------------------------------------------

    #[test]
    fn match_cap_from_limits_is_a_termination_not_an_error() {
        let haystack = "x".repeat(40);
        let scan = find_all(&haystack, "x", &TextLimits::TINY).unwrap();
        assert_eq!(scan.len(), TextLimits::TINY.max_matches);
        assert_eq!(scan.termination, MatchTermination::MatchCapReached);
        assert!(!scan.is_complete());
    }

    #[test]
    fn smaller_of_the_two_caps_wins() {
        let haystack = "x".repeat(40);
        let options = SearchOptions { max_matches: 3, ..SearchOptions::default() };
        let scan = find_all_with(&haystack, "x", &options, &TextLimits::TINY).unwrap();
        assert_eq!(scan.len(), 3);
        assert_eq!(scan.termination, MatchTermination::MatchCapReached);

        // And the limit wins when the option is the looser of the two.
        let options = SearchOptions { max_matches: 1000, ..SearchOptions::default() };
        let scan = find_all_with(&haystack, "x", &options, &TextLimits::TINY).unwrap();
        assert_eq!(scan.len(), TextLimits::TINY.max_matches);
    }

    #[test]
    fn zero_cap_reports_capped_with_no_matches() {
        let options = SearchOptions { max_matches: 0, ..SearchOptions::default() };
        let scan = find_all_with("xxx", "x", &options, &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
        assert_eq!(scan.termination, MatchTermination::MatchCapReached);
    }

    #[test]
    fn oversized_document_is_refused() {
        let haystack = "x".repeat(TextLimits::TINY.max_document_bytes + 1);
        let err = find_all(&haystack, "x", &TextLimits::TINY).unwrap_err();
        assert_eq!(err.code, crate::TextErrorCode::LimitExceeded);
        assert!(err.detail.contains("document"));
    }

    #[test]
    fn oversized_needle_is_refused() {
        let needle = "n".repeat(TextLimits::TINY.max_pattern_bytes + 1);
        let err = find_all("haystack", &needle, &TextLimits::TINY).unwrap_err();
        assert_eq!(err.code, crate::TextErrorCode::LimitExceeded);
        assert!(err.detail.contains("pattern"));
    }

    // -- count_occurrences ----------------------------------------------------

    #[test]
    fn counts_non_overlapping_occurrences() {
        assert_eq!(count_occurrences("aaaa", "aa", &TextLimits::DEFAULT).unwrap(), 2);
        assert_eq!(count_occurrences("abcabc", "abc", &TextLimits::DEFAULT).unwrap(), 2);
        assert_eq!(count_occurrences("abc", "z", &TextLimits::DEFAULT).unwrap(), 0);
        assert_eq!(count_occurrences("abc", "", &TextLimits::DEFAULT).unwrap(), 0);
    }

    #[test]
    fn count_refuses_rather_than_returning_a_truncated_number() {
        let haystack = "x".repeat(40);
        let err = count_occurrences(&haystack, "x", &TextLimits::TINY).unwrap_err();
        assert_eq!(err.code, crate::TextErrorCode::LimitExceeded);
    }

    // -- step accounting -------------------------------------------------------

    #[test]
    fn horspool_skips_instead_of_walking_every_byte() {
        let haystack = "abcdefghijklmnop".repeat(64);
        let scan = find_all(&haystack, "zzzzzzzz", &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
        assert!(
            scan.steps < haystack.len(),
            "sublinear scan expected: {} steps for {} bytes",
            scan.steps,
            haystack.len()
        );
    }

    #[test]
    fn steps_are_reported_for_a_successful_scan() {
        let scan = find_all("hello world", "world", &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 1);
        assert!(scan.steps > 0);
    }

    #[test]
    fn adversarial_repeated_prefix_stays_bounded() {
        // Horspool's worst case: every window matches almost to the end.
        let haystack = "a".repeat(4000);
        let needle = format!("{}b", "a".repeat(100));
        let scan = find_all(&haystack, &needle, &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
        assert!(scan.is_complete());
        // Bounded by the classic O(n*m) ceiling and nothing worse.
        assert!(
            scan.steps <= haystack.len() * needle.len() + haystack.len(),
            "steps {}",
            scan.steps
        );
    }

    #[test]
    fn adversarial_tolerant_needle_stays_bounded() {
        // Many near-misses for the anchor, each failing late in verification.
        let haystack = "ab ".repeat(2000);
        let needle = "ab ab ab ab ab X";
        let scan =
            find_all_with(haystack.as_str(), needle, &tolerant(), &TextLimits::DEFAULT).unwrap();
        assert!(scan.is_empty());
        assert!(scan.is_complete());
        assert!(scan.steps <= haystack.len() * needle.len(), "steps {}", scan.steps);
    }

    #[test]
    fn adversarial_binary_ish_content_does_not_panic() {
        // Control characters, lone-looking bytes rendered as escapes, and a
        // needle that is a prefix of a longer repeated run.
        let haystack = "\u{0}\u{1}\u{7f}\u{feff}".repeat(200);
        let scan = find_all(&haystack, "\u{1}\u{7f}", &TextLimits::DEFAULT).unwrap();
        assert_eq!(scan.len(), 200);
        for m in &scan.matches {
            assert_eq!(m.text(&haystack), Some("\u{1}\u{7f}"));
        }
    }

    // -- wire shapes ------------------------------------------------------------

    #[test]
    fn options_serialize_in_camel_case() {
        let json = serde_json::to_string(&SearchOptions::default()).unwrap();
        assert!(json.contains("\"ignoreWhitespaceRuns\":false"), "{json}");
        assert!(json.contains("\"wholeLine\":false"), "{json}");
        assert!(json.contains("\"case\":\"sensitive\""), "{json}");
        let back: SearchOptions = serde_json::from_str(&json).unwrap();
        assert_eq!(back, SearchOptions::default());
    }

    #[test]
    fn options_accept_partial_json() {
        let parsed: SearchOptions =
            serde_json::from_str(r#"{"case":"ascii_insensitive"}"#).unwrap();
        assert_eq!(parsed.case, MatchCase::AsciiInsensitive);
        assert_eq!(parsed.max_matches, usize::MAX);
        assert!(!parsed.whole_line);
    }

    // -- differential against a naive reference ---------------------------------

    /// The obvious O(n*m) scan, written independently of the shift tables so a
    /// wrong table entry shows up as a disagreement rather than as a plausible
    /// answer.
    fn naive_all(haystack: &str, needle: &str) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        let mut i = 0usize;
        while i + needle.len() <= haystack.len() {
            if haystack.as_bytes()[i..i + needle.len()] == *needle.as_bytes() {
                out.push((i, i + needle.len()));
                i += needle.len();
            } else {
                i += 1;
            }
        }
        out
    }

    fn naive_last(haystack: &str, needle: &str) -> Option<(usize, usize)> {
        (0..=haystack.len().checked_sub(needle.len())?)
            .rev()
            .find(|&i| haystack.as_bytes()[i..i + needle.len()] == *needle.as_bytes())
            .map(|i| (i, i + needle.len()))
    }

    /// Every string over `{a, b}` up to `max_len`, in a fixed order.
    fn binary_strings(max_len: u32) -> Vec<String> {
        let mut out = vec![String::new()];
        for len in 1..=max_len {
            for bits in 0..(1u32 << len) {
                out.push((0..len).map(|k| if bits >> k & 1 == 0 { 'a' } else { 'b' }).collect());
            }
        }
        out
    }

    #[test]
    fn agrees_with_the_naive_scan_on_every_short_binary_string() {
        let haystacks = binary_strings(8);
        let needles = binary_strings(3);
        let mut checked = 0usize;
        for haystack in &haystacks {
            for needle in &needles {
                if needle.is_empty() {
                    continue;
                }
                let expected = naive_all(haystack, needle);
                let scan = find_all(haystack, needle, &TextLimits::DEFAULT).unwrap();
                assert_eq!(spans(&scan), expected, "find_all({haystack:?}, {needle:?})");
                assert_eq!(
                    count_occurrences(haystack, needle, &TextLimits::DEFAULT).unwrap(),
                    expected.len(),
                    "count({haystack:?}, {needle:?})"
                );
                assert_eq!(
                    find_first(haystack, needle).map(|m| span_of(&m)),
                    naive_all(haystack, needle).first().copied(),
                    "find_first({haystack:?}, {needle:?})"
                );
                assert_eq!(
                    find_last(haystack, needle).map(|m| span_of(&m)),
                    naive_last(haystack, needle),
                    "find_last({haystack:?}, {needle:?})"
                );
                checked += 1;
            }
        }
        assert!(checked > 5_000, "only {checked} pairs checked");
    }

    #[test]
    fn case_insensitive_agrees_with_the_naive_scan() {
        // Same corpus, upper-cased haystacks against lower-case needles.
        let haystacks = binary_strings(7);
        let needles = binary_strings(3);
        for haystack in &haystacks {
            let upper = haystack.to_ascii_uppercase();
            for needle in &needles {
                if needle.is_empty() {
                    continue;
                }
                let expected = naive_all(haystack, needle);
                let scan =
                    find_all_with(&upper, needle, &insensitive(), &TextLimits::DEFAULT).unwrap();
                assert_eq!(spans(&scan), expected, "{upper:?} / {needle:?}");
            }
        }
    }

    // -- internals ---------------------------------------------------------------

    #[test]
    fn tokenizer_splits_runs() {
        let toks = tokenize("  a\tb  ");
        assert_eq!(toks.len(), 5);
        assert!(matches!(toks[0], Tok::Ws));
        assert!(matches!(toks[1], Tok::Lit("a")));
        assert!(matches!(toks[2], Tok::Ws));
        assert!(matches!(toks[3], Tok::Lit("b")));
        assert!(matches!(toks[4], Tok::Ws));
        assert!(tokenize("").is_empty());
    }

    #[test]
    fn line_edge_predicates_agree_with_crlf() {
        let bytes = b"a\r\nb";
        assert!(is_line_start(bytes, 0));
        assert!(!is_line_start(bytes, 2), "the \\n of a CRLF is not a line start");
        assert!(is_line_start(bytes, 3));
        assert!(is_line_end(bytes, 1));
        assert!(!is_line_end(bytes, 2), "position on \\n of CRLF already ate the \\r");
        assert!(is_line_end(bytes, 4));
    }
}

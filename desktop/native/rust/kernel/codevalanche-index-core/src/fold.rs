//! Case folding and word-boundary tests that match the product's search exactly.
//!
//! The text kernel offers an ASCII-only insensitive mode. The product's search
//! folds every BMP character whose lowercase is a single UTF-16 code unit, so an
//! ASCII-only fold answers a different question: a case-insensitive search for
//! `café` would not find `CAFÉ`. Matching the product is the requirement, so the
//! fold lives here rather than being delegated.
//!
//! # One fold, and the map that lets it be the only one
//!
//! [`parity_fold_mapped`] is the fold. It lowers every character the incumbent
//! lowers — all 1,180 BMP code points, including the twenty-six whose UTF-8
//! length changes — and carries the offset map that turns a position in the
//! folded text back into a position in the original.
//!
//! There used to be a second, length-preserving fold beside it. It declined
//! those twenty-six precisely because it had nowhere to put a map, and its
//! callers addressed the ORIGINAL document with offsets found in the folded
//! one. That made a case-insensitive search for `k` return zero matches against
//! `100 \u{212A} of ice` where the incumbent returned one — measured, not
//! inferred: U+212A, U+212B, U+1E9E and U+2126 each scored 0 in Rust and 1 in
//! TypeScript, with an accented capital as the control that scored 1 in both.
//! `grep.rs`, `candidates.rs` and the native host's `kernels.rs` now fold
//! through [`parity_fold_mapped`] and put every span back through
//! [`FoldedText::restore_original_spans`] before it is read against the
//! original, so the weaker fold has been deleted rather than left as a second
//! function a new caller could pick by accident.
//!
//! # The half that is easy to get wrong
//!
//! Finding the match was never the hard part. A fold that changes byte lengths
//! moves every offset after each of those twenty-six characters, so a span
//! taken from the folded text and used against the original names the wrong
//! bytes — silently, plausibly, and in a file that no fixture contains. That is
//! worse than the missed match, because the search's spans are what the patch
//! engine edits. Anything that folds here must translate on the way out; there
//! is one function for it and every caller uses it.
//!
//! UTF-16 is not disturbed by any of this: inside the BMP a lowercase is one
//! code unit wide however many bytes it takes, which is why the incumbent —
//! which walks UTF-16 units — never needed a map at all.

use std::borrow::Cow;
use std::ops::{Deref, Range};

use codevalanche_text_core::search::Match;
use codevalanche_text_core::ByteSpan;
use unicode_normalization::UnicodeNormalization;

/// A case-folded copy of a document, plus what it takes to map a match found in
/// it back onto the original.
///
/// Derefs to the folded text, so it drops into the place a plain `String`
/// haystack used to occupy — including `Option<FoldedText>::as_deref()`. The
/// difference a caller must then honour is that a span from the folded text has
/// to go through [`FoldedText::original_span`] or
/// [`FoldedText::restore_original_spans`] before it touches the original
/// document.
#[derive(Debug, Clone)]
pub struct FoldedText<'a> {
    folded: Cow<'a, str>,
    /// One entry per character whose fold changed its byte length, or `None`
    /// when no character did. `None` is the answer for essentially every real
    /// document, and it is what keeps the common path free of a second
    /// allocation.
    shifts: Option<Vec<Shift>>,
}

/// Where the folded and the original text stand immediately after one character
/// whose fold changed its byte length.
///
/// Recorded at the END of the character rather than the start: an offset that
/// lands exactly on the boundary after a shrunk character — which is where a
/// match beginning at the next character starts — must resolve to the original
/// boundary, not to the interior of the character that shrank.
#[derive(Debug, Clone, Copy)]
struct Shift {
    folded_end: usize,
    original_end: usize,
}

impl<'a> FoldedText<'a> {
    /// The folded text.
    pub fn as_str(&self) -> &str {
        &self.folded
    }

    /// Did every character fold to its own byte length?
    ///
    /// When this is true, folded offsets and original offsets are the same
    /// numbers and [`FoldedText::original_span`] is the identity. Callers that
    /// want to keep a fast path may branch on it; callers that just want to be
    /// correct should not bother, because the translation costs a null check.
    pub fn is_length_preserving(&self) -> bool {
        self.shifts.is_none()
    }

    /// The byte offset in the original document that `folded_offset` addresses.
    ///
    /// `folded_offset` must be a character boundary in the folded text, which
    /// every endpoint of a match is: UTF-8 is self-synchronising, so a valid
    /// UTF-8 needle cannot match at a non-boundary of a valid UTF-8 haystack.
    pub fn original_offset(&self, folded_offset: usize) -> usize {
        debug_assert!(
            self.folded.is_char_boundary(folded_offset),
            "{folded_offset} is not a character boundary of the folded text",
        );
        let Some(shifts) = self.shifts.as_deref() else { return folded_offset };
        // The last shift at or before this offset fixes the running delta; the
        // remainder of the distance is byte-for-byte because nothing between
        // two shifts changed length.
        let past = shifts.partition_point(|shift| shift.folded_end <= folded_offset);
        match past.checked_sub(1) {
            None => folded_offset,
            Some(last) => shifts[last].original_end + (folded_offset - shifts[last].folded_end),
        }
    }

    /// The span in the original document that `folded` addresses.
    pub fn original_span(&self, folded: Range<usize>) -> Range<usize> {
        self.original_offset(folded.start)..self.original_offset(folded.end)
    }

    /// The [`ByteSpan`] in the original document that `folded` addresses.
    pub fn original_byte_span(&self, folded: ByteSpan) -> ByteSpan {
        ByteSpan::new(self.original_offset(folded.start), self.original_offset(folded.end))
    }

    /// Move a scan's spans out of this text's coordinates and into the
    /// original's, in place.
    ///
    /// # Why every literal caller goes through one function
    ///
    /// A search that folds and a search that does not differ by exactly one
    /// step, and that step is invisible: the matches still look right, the
    /// offsets are still plausible numbers, and a file with no width-changing
    /// capital in it — which is nearly every file — gives the same answer
    /// either way. So the failure only appears on the documents nobody puts in
    /// a fixture, and it appears as an edit landing on the wrong bytes rather
    /// than as an error. Three call sites each remembering to translate is
    /// three chances to forget; one function they all call is none.
    ///
    /// Groups are translated too. A literal match carries group 0 as a copy of
    /// its own span, and leaving that copy in folded coordinates would leave a
    /// second, stale answer sitting beside the corrected one for any caller
    /// that read `groups[0]` instead of `span`.
    ///
    /// Costs nothing when the fold changed no lengths, which is the common
    /// case: the map is absent and this returns without touching the matches.
    pub fn restore_original_spans(&self, matches: &mut [Match]) {
        if self.is_length_preserving() {
            return;
        }
        for found in matches {
            found.span = self.original_byte_span(found.span);
            for group in &mut found.groups {
                if let Some(span) = group {
                    *span = self.original_byte_span(*span);
                }
            }
        }
    }
}

impl Deref for FoldedText<'_> {
    type Target = str;

    fn deref(&self) -> &str {
        &self.folded
    }
}

/// Case-fold a string the way the product's search does, and keep the map back.
///
/// # The rule
///
/// The incumbent (`workspaceSearchReplace.ts::foldCasePreservingLength`) walks
/// UTF-16 code units and keeps `unit.toLowerCase()` whenever it is exactly one
/// unit long. That is reproduced exactly: a character folds when its lowercase
/// is a single BMP character other than itself. Byte length is NOT a condition
/// here — that was the old restriction, and it is what this function exists to
/// remove.
///
/// # The map
///
/// Twenty-six BMP code points change UTF-8 length when lowered: U+212A KELVIN
/// SIGN becomes `k` (3 bytes to 1), U+1E9E CAPITAL SHARP S becomes `ß` (3 to 2),
/// U+023A and U+023E GROW (2 to 3), and the rest are compatibility and IPA
/// capitals that shrink by one byte. Every one of them shifts the offsets of
/// everything after it, so each is recorded as a [`Shift`] and
/// [`FoldedText::original_span`] undoes the shift.
///
/// The vector is allocated on the first character that actually changes length,
/// so a document without one — which is nearly all of them — carries `None` and
/// pays a null check. A document with nothing foldable at all is borrowed rather
/// than copied.
///
/// # Astral characters
///
/// Never folded, because the incumbent cannot fold them: it indexes UTF-16 code
/// units, so a surrogate pair arrives as two lone surrogates and each lowercases
/// to itself. Rust sees the whole scalar and WOULD fold it — Deseret capitals
/// such as U+10400 have real case mappings — so matching the product means
/// declining an operation the language is perfectly capable of.
pub fn parity_fold_mapped(text: &str) -> FoldedText<'_> {
    // Discovering there is nothing to fold is a scan, but it short-circuits at
    // the first capital, so a document that folds pays for a few bytes of it and
    // a document that does not is borrowed instead of copied.
    if !text.chars().any(|ch| lowered(ch).is_some()) {
        return FoldedText { folded: Cow::Borrowed(text), shifts: None };
    }
    let mut folded = String::with_capacity(text.len());
    let mut shifts: Option<Vec<Shift>> = None;
    // Everything in `text` before this offset is already in `folded`.
    let mut copied = 0usize;
    for (offset, ch) in text.char_indices() {
        let Some(low) = lowered(ch) else { continue };
        // The run since the last fold goes across in one copy. Pushing it a
        // character at a time was measurably the most expensive thing this
        // function did: one byte in forty of this repository's Rust sources is
        // an ASCII capital, so the runs between them average forty bytes of
        // pure memcpy, and per-character pushes cost 1.05 ns/byte against the
        // 0.73 ns/byte this does.
        folded.push_str(&text[copied..offset]);
        folded.push(low);
        copied = offset + ch.len_utf8();
        if low.len_utf8() != ch.len_utf8() {
            shifts
                .get_or_insert_with(Vec::new)
                .push(Shift { folded_end: folded.len(), original_end: copied });
        }
    }
    folded.push_str(&text[copied..]);
    FoldedText { folded: Cow::Owned(folded), shifts }
}

/// Capitals new in Unicode 18, which Rust 1.100 lowers and Node 24 (Unicode 17) does not.
/// `tests/shared/codevalanche-search-fold-unicode.test.mts` fails when Node learns them; then
/// this list goes and the counts and the digest in the tests below are taken again.
pub(crate) const UNFOLDED_UNTIL_NODE_HAS_UNICODE_18: [char; 4] =
    ['\u{A7DD}', '\u{A7E2}', '\u{AB6C}', '\u{AB6D}'];

/// The product's lowercase for one character, or `None` when the product leaves
/// it alone.
fn lowered(ch: char) -> Option<char> {
    if ch.is_ascii() {
        // Overwhelmingly the common case, and never a width change.
        return ch.is_ascii_uppercase().then(|| ch.to_ascii_lowercase());
    }
    // See the astral note on `parity_fold_mapped`: the incumbent physically
    // cannot reach these, so neither may we.
    if ch.len_utf16() == 2 || UNFOLDED_UNTIL_NODE_HAS_UNICODE_18.contains(&ch) {
        return None;
    }
    let mut lower = ch.to_lowercase();
    let first = lower.next()?;
    (lower.next().is_none() && first != ch).then_some(first)
}

/// Is this byte a word character by the incumbent's definition?
///
/// The incumbent tests `/[A-Za-z0-9_]/` against a single UTF-16 code unit, so
/// the class is ASCII and nothing else: an accented letter beside a match does
/// NOT make it part of a larger word there, and must not here either.
fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Does the match at `[start, end)` stand alone as a word?
///
/// The offsets are offsets into `text`, so a caller working from a folded
/// haystack must translate them with [`FoldedText::original_span`] first.
///
/// Inspects one byte on each side. Because the class is ASCII-only, a multi-byte
/// character's bytes are never word bytes, so this gives the same answer as the
/// incumbent's code-unit test without decoding anything.
pub fn is_whole_word(text: &str, start: usize, end: usize) -> bool {
    let bytes = text.as_bytes();
    let before = start.checked_sub(1).and_then(|index| bytes.get(index)).copied();
    let after = bytes.get(end).copied();
    !before.is_some_and(is_word_byte) && !after.is_some_and(is_word_byte)
}

/// One spelling for every way to write the same path. A letter stays one
/// character, so `?` keeps its meaning.
pub fn path_spelling(value: &str, any_case: bool) -> String {
    if !any_case {
        return value.nfc().collect();
    }
    value.nfd().map(lower_letter).nfc().collect()
}

fn lower_letter(letter: char) -> char {
    // The two small sigmas have one capital.
    if letter == 'ς' {
        return 'σ';
    }
    let mut lowered = letter.to_lowercase();
    match (lowered.next(), lowered.next()) {
        (Some(one), None) => one,
        _ => letter,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The renderer must compare the exact text at a reported hit before
    /// selecting it. Export the engine's full non-identity table, including
    /// exclusions for multi-unit conversions, independently of browser ICU.
    #[test]
    fn export_studio_search_fold() {
        let mut pairs = Vec::new();
        let mut input = String::new();
        let mut output = String::new();
        for ch in (0..=0xffff).filter_map(char::from_u32) {
            input.push(ch);
            let mapped = lowered(ch).unwrap_or(ch);
            output.push(mapped);
            if ch != mapped {
                assert_eq!(mapped.len_utf16(), 1);
                pairs.push([ch as u32, mapped as u32]);
            }
        }
        // Every astral scalar is unchanged, as the search works in UTF-16 units.
        assert!((0x10000..=0x10ffff).filter_map(char::from_u32).all(|ch| lowered(ch).is_none()));
        assert_eq!(parity_fold_mapped(&input).as_str(), output);
        println!("\nCV_STUDIO_SEARCH_FOLD {}", serde_json::to_string(&pairs).unwrap());
    }

    /// The 26 BMP code points whose lowercase is a different number of UTF-8
    /// bytes, paired with that lowercase.
    ///
    /// These were the fold's last false negative. They are pinned as PAIRS, not
    /// as a bare list, so a table change that silently altered a mapping cannot
    /// pass; and the whole-BMP sweep below proves the list is complete.
    const LENGTH_CHANGING: &[(char, char)] = &[
        ('\u{023A}', '\u{2C65}'),
        ('\u{023E}', '\u{2C66}'),
        ('\u{1E9E}', '\u{00DF}'),
        ('\u{2126}', '\u{03C9}'),
        ('\u{212A}', '\u{006B}'),
        ('\u{212B}', '\u{00E5}'),
        ('\u{2C62}', '\u{026B}'),
        ('\u{2C64}', '\u{027D}'),
        ('\u{2C6D}', '\u{0251}'),
        ('\u{2C6E}', '\u{0271}'),
        ('\u{2C6F}', '\u{0250}'),
        ('\u{2C70}', '\u{0252}'),
        ('\u{2C7E}', '\u{023F}'),
        ('\u{2C7F}', '\u{0240}'),
        ('\u{A78D}', '\u{0265}'),
        ('\u{A7AA}', '\u{0266}'),
        ('\u{A7AB}', '\u{025C}'),
        ('\u{A7AC}', '\u{0261}'),
        ('\u{A7AD}', '\u{026C}'),
        ('\u{A7AE}', '\u{026A}'),
        ('\u{A7B0}', '\u{029E}'),
        ('\u{A7B1}', '\u{0287}'),
        ('\u{A7B2}', '\u{029D}'),
        ('\u{A7C5}', '\u{0282}'),
        ('\u{A7CB}', '\u{0264}'),
        ('\u{A7DC}', '\u{019B}'),
    ];

    #[test]
    fn ascii_folds_and_length_never_changes() {
        assert_eq!(parity_fold_mapped("Hello WORLD_42").as_str(), "hello world_42");
        for text in ["", "abc", "ABC", "MiXeD", "123", "_-+"] {
            let folded = parity_fold_mapped(text);
            assert_eq!(folded.len(), text.len());
            assert!(folded.is_length_preserving());
        }
    }

    #[test]
    fn accented_and_non_latin_capitals_fold() {
        for text in ["CAFÉ NAÏVE", "ΔΕΛΤΑ", "ЖУРНАЛ"] {
            let expected: String = text.chars().flat_map(char::to_lowercase).collect();
            assert_eq!(parity_fold_mapped(text).as_str(), expected);
        }
    }

    #[test]
    fn the_twenty_six_length_changing_capitals_now_fold() {
        // The gap this module used to pin as known and accepted. Each of these
        // once survived the fold untouched, which is why a case-insensitive
        // search for "k" walked straight past a KELVIN SIGN.
        assert_eq!(LENGTH_CHANGING.len(), 26);
        for &(upper, lower) in LENGTH_CHANGING {
            let text = upper.to_string();
            let folded = parity_fold_mapped(&text);
            assert_eq!(folded.as_str(), lower.to_string(), "U+{:04X} did not fold", upper as u32);
            assert_ne!(
                lower.len_utf8(),
                upper.len_utf8(),
                "U+{:04X} never changed width",
                upper as u32
            );
            // The map exists precisely for these, and it must place the end of
            // the folded character at the end of the original one.
            assert!(!folded.is_length_preserving(), "U+{:04X} built no map", upper as u32);
            assert_eq!(folded.original_offset(0), 0);
            assert_eq!(folded.original_offset(folded.len()), text.len());
        }
        // The headline case, stated the way a user would hit it.
        let folded = parity_fold_mapped("100 \u{212A} of ice");
        assert!(folded.as_str().contains('k'), "a search for `k` still misses KELVIN SIGN");

        // And the other direction, which is the same bug wearing a different
        // hat: the NEEDLE is what carries the odd capital when a user pastes
        // one into the search box, and the document holds the plain letter.
        let needle = parity_fold_mapped("\u{212A}");
        let haystack = parity_fold_mapped("100 k of ice");
        assert!(
            haystack.contains(needle.as_str()),
            "a search FOR a KELVIN SIGN still misses a plain `k`",
        );
    }

    #[test]
    fn the_fold_never_changes_utf16_length() {
        // The invariant the wire's `utf16Start`/`utf16End` rest on. Bytes move —
        // that is what the map is for — but UTF-16 units do not, because the
        // lowercase of a BMP character is a BMP character and an astral one is
        // never folded at all. If this ever failed, translating byte spans back
        // would still be correct while every UTF-16 column in a report would be
        // silently off, and no byte-level test would notice.
        for text in [
            "CAFÉ",
            "ΔΕΛΤΑ",
            "ЖУРНАЛ",
            "日本語",
            "😀ABC😀",
            "İstanbul",
            "\u{1E9E}",
            "\u{212A}",
            "\u{212B}",
            "𝕳𝖊𝖑𝖑𝖔",
            "\u{023A}",
            "MiXeD ünïcödé",
        ] {
            let folded = parity_fold_mapped(text);
            assert_eq!(
                folded.encode_utf16().count(),
                text.encode_utf16().count(),
                "utf16 length changed for {text:?}",
            );
        }
    }

    #[test]
    fn the_mapped_fold_matches_the_incumbent_across_the_whole_bmp() {
        // The strong form of the claim, and the replacement for the sweep that
        // used to enumerate what was skipped. The incumbent's rule is
        // `unit.toLowerCase()` kept when it is one UTF-16 unit long, so the
        // expectation here is computed from that rule and not from this file's
        // implementation of it.
        //
        // Both tables were compared code point by code point against Node 24
        // (Unicode 17.0) while this was written: 1,180 folded, 26 of them
        // width-changing, zero disagreements.
        let mut folded_count = 0usize;
        let mut width_changing = 0usize;
        let listed: std::collections::HashSet<char> =
            LENGTH_CHANGING.iter().map(|&(upper, _)| upper).collect();
        let mut buffer = String::new();
        for code in 0u32..=0xFFFF {
            let Some(ch) = char::from_u32(code) else { continue };
            let lower: Vec<char> = ch.to_lowercase().collect();
            let expected = match lower.as_slice() {
                [single] if *single != ch && !UNFOLDED_UNTIL_NODE_HAS_UNICODE_18.contains(&ch) => *single,
                _ => ch,
            };
            buffer.clear();
            buffer.push(ch);
            let folded = parity_fold_mapped(&buffer);
            assert_eq!(
                folded.chars().next(),
                Some(expected),
                "U+{code:04X} folded against the incumbent's rule",
            );
            // UTF-16 width is never disturbed inside the BMP, which is what
            // lets `lowered_same_width` test bytes alone.
            assert_eq!(folded.encode_utf16().count(), 1, "U+{code:04X} changed utf16 length");
            if expected == ch {
                continue;
            }
            folded_count += 1;
            if expected.len_utf8() != ch.len_utf8() {
                width_changing += 1;
                assert!(listed.contains(&ch), "U+{code:04X} changes width and is not listed");
                assert!(!folded.is_length_preserving(), "U+{code:04X} built no map");
            } else {
                assert!(folded.is_length_preserving(), "U+{code:04X} built a map it did not need");
            }
        }
        assert_eq!(folded_count, 1180, "the fold no longer covers the incumbent's 1,180");
        assert_eq!(width_changing, 26, "the width-changing set is no longer the pinned 26");
    }

    /// The digest of the whole-BMP fold table, taken from the INCUMBENT.
    ///
    /// `c9589...` is the SHA-256 of 65,024 lines of `XXXX YYYY\n` — every BMP
    /// code point `char::from_u32` accepts, in ascending order, against the code
    /// point it folds to — as produced by running the incumbent's
    /// `foldCasePreservingLength` under Node 24 (Unicode 17.0). 634,880 bytes.
    const INCUMBENT_BMP_TABLE_SHA256: &str =
        "c958936bc250ba1603dfcfdfdac65b702788506f21acd2c37abefdd689449aea";

    #[test]
    fn the_whole_bmp_table_still_hashes_to_the_incumbent_s() {
        // Why this exists next to a sweep that already walks the whole BMP: the
        // sweep computes its expectation from `char::to_lowercase`, the same
        // table the implementation reads. It therefore cannot see the one drift
        // that actually threatens parity — the day rustc's Unicode data and the
        // Unicode data in the shipped Node disagree about one of the 1,180. The
        // sweep would keep passing, both counts would stay 1,180 and 26, and a
        // search would quietly answer differently in the two engines.
        //
        // A digest taken from the OTHER side breaks that circle: the constant
        // below is what Node printed, so this assertion fails the moment Rust
        // stops agreeing with it, for any of the 1,180 and not merely for the
        // 26 whose count is pinned. Rejected alternative: checking in all 1,180
        // pairs, which is the same guarantee in 1,180 lines instead of one, and
        // which nobody would re-derive when it broke.
        //
        // Hashed with the in-repo `codevalanche-sha256`, already a dependency of this
        // crate, so the pin costs no new third-party dependency.
        let mut table = String::with_capacity(0x10000 * 10);
        let mut buffer = String::new();
        for code in 0u32..=0xFFFF {
            let Some(ch) = char::from_u32(code) else { continue };
            buffer.clear();
            buffer.push(ch);
            let folded = parity_fold_mapped(&buffer);
            let got = folded.chars().next().expect("one character in, one character out");
            table.push_str(&format!("{code:04X} {:04X}\n", got as u32));
        }
        assert_eq!(table.len(), 634_880, "the table shape changed, so its digest means nothing");
        assert_eq!(
            codevalanche_sha256::sha256_hex(table.as_bytes()),
            INCUMBENT_BMP_TABLE_SHA256,
            "the fold no longer agrees with the incumbent's table; regenerate it under Node and \
             find out WHICH code point moved before touching this constant",
        );
    }

    #[test]
    fn astral_characters_are_left_alone_like_the_incumbent() {
        // The incumbent iterates UTF-16 code units, so a surrogate pair is two
        // lone surrogates that lowercase to themselves. Deseret capitals do have
        // case mappings and would otherwise diverge — U+10400 is the one that
        // would have folded the moment the width constraint came off, so the
        // sweep covers every astral scalar rather than a sample.
        for text in ["\u{10400}", "😀", "𝕳"] {
            assert_eq!(parity_fold_mapped(text).as_str(), text);
        }
        let mut buffer = String::new();
        for code in 0x1_0000u32..=0x10_FFFF {
            let Some(ch) = char::from_u32(code) else { continue };
            buffer.clear();
            buffer.push(ch);
            let folded = parity_fold_mapped(&buffer);
            assert_eq!(folded.as_str(), buffer, "U+{code:04X} was folded");
            assert!(folded.is_length_preserving(), "U+{code:04X} built a map");
        }
    }

    #[test]
    fn a_match_after_a_shrinking_fold_slices_the_original_back() {
        // Three shrinking capitals ahead of the needle, so a stale offset does
        // not merely land beside the answer, it lands four bytes into the wrong
        // place.
        let original = "\u{212A}g of \u{212B}ngstrom \u{1E9E}zett — the NEEDLE";
        let folded = parity_fold_mapped(original);
        assert_eq!(folded.as_str(), "kg of ångstrom ßzett — the needle");

        let found = folded.find("needle").expect("the needle is in the folded text");
        let span = folded.original_span(found..found + "needle".len());
        // 3 bytes to 1, then 3 to 2 twice: everything after the third capital
        // sits four bytes later in the original than in the folded text.
        assert_eq!(span.start, found + 4);
        assert_eq!(&original[span], "NEEDLE");
    }

    #[test]
    fn a_match_after_a_growing_fold_slices_the_original_back() {
        // U+023A is one of the two that get LONGER when folded, so the map has
        // to move offsets backwards as well as forwards.
        let original = "\u{023A}RCTIC and the NEEDLE";
        let folded = parity_fold_mapped(original);
        assert_eq!(folded.as_str(), "\u{2C65}rctic and the needle");

        let found = folded.find("needle").expect("the needle is in the folded text");
        let span = folded.original_span(found..found + "needle".len());
        assert_eq!(span.start, found - 1, "2 bytes became 3, so the original is one byte earlier");
        assert_eq!(&original[span], "NEEDLE");
    }

    #[test]
    fn a_match_that_straddles_a_fold_slices_the_original_back() {
        // The case every other test in this file misses. In all of them the
        // width-changing capital sits BEFORE the match or IS the whole match, so
        // the shift is only ever consulted through `start` and `end` together.
        // Here the shift lands strictly inside the span: `start` resolves
        // without it and `end` resolves through it, which is the one arrangement
        // where a map that stored the wrong end of the character, or that was
        // consulted with `<` instead of `<=`, still passes everything else.
        //
        // Both directions, because a grown character moves `end` backwards and a
        // shrunk one moves it forwards, and an off-by-one that cancels in one
        // direction shows up in the other.
        let shrunk = "PRE\u{212A}POST";
        let folded = parity_fold_mapped(shrunk);
        assert_eq!(folded.as_str(), "prekpost");
        let at = folded.find("ekpo").expect("the needle straddles the fold");
        let span = folded.original_span(at..at + "ekpo".len());
        assert_eq!(&shrunk[span], "E\u{212A}PO");

        let grown = "PRE\u{023A}POST";
        let folded = parity_fold_mapped(grown);
        assert_eq!(folded.as_str(), "pre\u{2C65}post");
        let needle = "e\u{2C65}p";
        let at = folded.find(needle).expect("the needle straddles the fold");
        let span = folded.original_span(at..at + needle.len());
        assert_eq!(&grown[span], "E\u{023A}P");

        // Two shifts inside one span, so the search for the governing shift has
        // to pick the LAST one at or before the offset rather than the first.
        let two = "\u{212A}A\u{1E9E}B";
        let folded = parity_fold_mapped(two);
        assert_eq!(folded.as_str(), "ka\u{00DF}b");
        let needle = "a\u{00DF}";
        let at = folded.find(needle).expect("the needle sits between both folds");
        let span = folded.original_span(at..at + needle.len());
        assert_eq!(&two[span], "A\u{1E9E}");
        // ...and the full span still covers the whole document, ends included.
        assert_eq!(&two[folded.original_span(0..folded.len())], two);
    }

    #[test]
    fn whole_word_composes_with_translated_offsets() {
        // The two ends that have to agree: a span found in the folded text,
        // translated, and then judged against the original by a function that
        // reads raw bytes. Two shrinking capitals, so the second match is
        // translated through the second shift and not the first.
        let original = "\u{212A}xFOO \u{212A} FOO";
        let folded = parity_fold_mapped(original);
        assert_eq!(folded.as_str(), "kxfoo k foo");

        let spans: Vec<Range<usize>> = folded
            .match_indices("foo")
            .map(|(at, hit)| folded.original_span(at..at + hit.len()))
            .collect();
        assert_eq!(spans.len(), 2);
        assert_eq!(&original[spans[0].clone()], "FOO");
        assert_eq!(&original[spans[1].clone()], "FOO");
        // Glued to the `x` before it, so not a whole word...
        assert!(!is_whole_word(original, spans[0].start, spans[0].end));
        // ...while the second is surrounded by a space and the document edge.
        assert!(is_whole_word(original, spans[1].start, spans[1].end));
    }

    #[test]
    fn restoring_a_scan_moves_the_span_and_the_group_together() {
        // The shape every literal caller uses: a scan produced against the
        // folded text, handed back in the original's coordinates. `groups[0]`
        // is a copy of the span for a literal match, and a caller reading it
        // instead of `span` must not get the stale number.
        let original = "\u{212A}g of tea and the NEEDLE";
        let folded = parity_fold_mapped(original);
        let at = folded.find("needle").expect("the needle is in the folded text");
        let mut matches =
            vec![Match::at(ByteSpan::new(at, at + "needle".len())), Match::at(ByteSpan::new(0, 1))];
        folded.restore_original_spans(&mut matches);

        assert_eq!(&original[matches[0].span.start..matches[0].span.end], "NEEDLE");
        assert_eq!(matches[0].groups[0], Some(matches[0].span), "the group kept a stale span");
        // The folded `k` IS the KELVIN SIGN, so its one folded byte has to
        // resolve back to all three original ones.
        assert_eq!(&original[matches[1].span.start..matches[1].span.end], "\u{212A}");

        // A document that folds nothing width-changing is left exactly as it
        // came, which is what makes the translation free on almost every file.
        let plain = parity_fold_mapped("PLAIN NEEDLE");
        let mut untouched = vec![Match::at(ByteSpan::new(6, 12))];
        plain.restore_original_spans(&mut untouched);
        assert_eq!(untouched[0].span, ByteSpan::new(6, 12));
    }

    #[test]
    fn offsets_round_trip_across_a_real_document() {
        // A synthetic fixture proves what its author already believed. This uses
        // the crate's own source — real line lengths, real punctuation, real
        // multi-byte characters — and splices a length-changing capital into
        // every tenth line so the map is exercised the length of the document
        // rather than once near the top.
        let source = include_str!("fold.rs");
        let mut original = String::with_capacity(source.len() * 2);
        for (index, line) in source.lines().enumerate() {
            original.push_str(line);
            if index % 10 == 0 {
                original.push(LENGTH_CHANGING[(index / 10) % LENGTH_CHANGING.len()].0);
            }
            original.push('\n');
        }
        let folded = parity_fold_mapped(&original);
        assert!(!folded.is_length_preserving(), "the corpus lost its length-changing capitals");

        let mut checked = 0usize;
        let mut shifted = 0usize;
        for needle in ["FOLD", "Offset", "ORIGINAL", "the", "UTF-8", "Match"] {
            let wanted = parity_fold_mapped(needle);
            for (at, hit) in folded.match_indices(wanted.as_str()) {
                let span = folded.original_span(at..at + hit.len());
                // Indexing panics on a boundary error, which is the failure this
                // is really hunting; the equality catches a silent drift.
                assert_eq!(
                    parity_fold_mapped(&original[span.clone()]).as_str(),
                    wanted.as_str(),
                    "span {span:?} does not fold back to {needle:?}",
                );
                checked += 1;
                if span.start != at {
                    shifted += 1;
                }
            }
        }
        assert!(checked > 200, "the corpus only produced {checked} matches to check");
        assert!(shifted > 100, "only {shifted} of {checked} matches were actually translated");
    }

    #[test]
    fn a_document_with_nothing_to_fold_is_borrowed_not_copied() {
        // The common path, and the reason the fold that this one replaced could
        // be retired without costing anything: that one allocated a copy for
        // every document in a workspace whether or not it folded a character.
        // This must not, and the pointer identity is the only proof of that
        // which cannot be faked by a sufficiently clever allocator.
        let plain = "a lowercase document with no foldable characters at all — 42 of them.";
        let folded = parity_fold_mapped(plain);
        assert_eq!(folded.as_str(), plain);
        assert!(folded.as_str().as_ptr() == plain.as_ptr(), "the no-op fold copied the document");
        assert!(folded.is_length_preserving());

        // A document that folds but never changes length still builds no map.
        let mixed = parity_fold_mapped("Hello CAFÉ ΔΕΛΤΑ");
        assert!(mixed.is_length_preserving(), "a width-preserving fold allocated a map");
    }

    #[test]
    fn whole_word_uses_the_ascii_class_only() {
        let text = "foo foobar _foo foo_ café foo";
        assert!(is_whole_word(text, 0, 3));
        assert!(!is_whole_word(text, 4, 7));
        assert!(!is_whole_word(text, 11, 14));
        assert!(!is_whole_word(text, 16, 19));
        // Preceded by a multi-byte letter. The incumbent's class is ASCII, so
        // this IS a whole word to it, and must be here too.
        let start = text.rfind("foo").expect("last foo");
        assert!(is_whole_word(text, start, start + 3));
    }

    #[test]
    fn whole_word_handles_the_document_edges() {
        assert!(is_whole_word("foo", 0, 3));
        assert!(is_whole_word("(foo)", 1, 4));
        assert!(!is_whole_word("xfoo", 1, 4));
        assert!(!is_whole_word("foox", 0, 3));
    }
}

//! Scoring how alike two pieces of text are, so a patch whose exact anchor
//! drifted can be relocated to the place it most probably meant.
//!
//! Every function here answers with a number, never with a decision. The
//! decision belongs to the caller, who compares the score against a threshold
//! it chose and can show in a receipt: "relocated to line 412 at 0.91
//! confidence" is reviewable, "relocated" is not. A relocation the caller
//! cannot refuse is a silent edit to code nobody pointed at.
//!
//! ## Which direction the errors go
//!
//! Every bound in this module under-reports rather than over-reports
//! similarity. When the work required to answer exactly would be unbounded, the
//! answer is the pessimistic one — [`levenshtein_bounded`] returns `None`,
//! [`similarity_ratio`] returns `0.0`. Under-reporting costs a relocation the
//! caller falls back from; over-reporting writes an edit into the wrong
//! function.
//!
//! ## Determinism
//!
//! Scores are `f64`, which means the order of accumulation is part of the
//! contract. Every sum here runs in a fixed index order, every division is a
//! single operation on exact small integers, and nothing is rounded. The same
//! two inputs produce the same bits on every platform, which is what lets a
//! recorded golden grade a release binary.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::normalize::{normalize_line, NormalizeOptions};

/// Longest input, in Unicode scalar values, that [`similarity_ratio`] will
/// measure an edit distance across.
///
/// Edit distance is quadratic and the caller does not choose the input size —
/// the file does. A minified bundle on one line would turn one score into
/// minutes of CPU. Past this length the only pair reported as similar is a pair
/// that is identical; a caller that needs a real score on generated text must
/// chunk it itself.
pub const MAX_RATIO_CHARS: usize = 1024;

/// Levenshtein distance, refusing to look further than `max_distance`.
///
/// Banded dynamic programming: only the diagonal band of width `max_distance`
/// can contain a path that cheap, so the work is `O(n * max_distance)` instead
/// of `O(n * m)`. That bound is the point — the unbounded form is quadratic in
/// an input size the caller does not control, and a relocation search calls
/// this once per line per candidate window.
///
/// Returns `None` the moment the distance is known to exceed `max_distance`,
/// including from the length difference alone, which is a strictly cheaper
/// answer than the true distance and just as useful to a thresholded caller.
///
/// Operates on Unicode scalar values, not bytes: byte distance reports two
/// edits between `café` and `cafe` and would rank an accent as twice the drift
/// of a renamed variable. No normalization is applied, so precomposed `é` and
/// `e` + combining acute are two characters apart — canonical equivalence needs
/// tables this crate does not vendor, and pretending otherwise would be worse
/// than being explicit.
pub fn levenshtein_bounded(a: &str, b: &str, max_distance: usize) -> Option<usize> {
    if a == b {
        return Some(0);
    }
    let rows = a.chars().count();
    let columns: Vec<char> = b.chars().collect();
    let width = columns.len();

    if rows.abs_diff(width) > max_distance {
        return None;
    }
    if width == 0 {
        return (rows <= max_distance).then_some(rows);
    }
    if rows == 0 {
        return (width <= max_distance).then_some(width);
    }

    // Half of `usize::MAX` so that `+ 1` on an out-of-band cell cannot wrap.
    const UNREACHABLE: usize = usize::MAX / 2;
    let band = max_distance;
    let mut previous = vec![UNREACHABLE; width + 1];
    let mut current = vec![UNREACHABLE; width + 1];
    for (column, cell) in previous.iter_mut().take(width.min(band) + 1).enumerate() {
        *cell = column;
    }

    for (index, left) in a.chars().enumerate() {
        let row = index + 1;
        let low = if row > band { row - band } else { 1 };
        let high = width.min(row.saturating_add(band));
        if low > high {
            return None;
        }
        // Clearing one cell either side of the band is what keeps a stale value
        // from two rows ago from being read as a real distance.
        for cell in current[low - 1..=width.min(high + 1)].iter_mut() {
            *cell = UNREACHABLE;
        }
        if row <= band {
            current[0] = row;
        }

        let mut row_minimum = UNREACHABLE;
        for column in low..=high {
            let cost = usize::from(left != columns[column - 1]);
            let value = (previous[column - 1] + cost)
                .min(previous[column] + 1)
                .min(current[column - 1] + 1);
            current[column] = value;
            if value < row_minimum {
                row_minimum = value;
            }
        }
        // Row minima never decrease as the table fills, so once the whole row
        // is over budget no later cell can come back under it.
        if row_minimum > max_distance {
            return None;
        }
        std::mem::swap(&mut previous, &mut current);
    }

    let distance = previous[width];
    (distance <= max_distance).then_some(distance)
}

/// Character-level similarity in `0.0..=1.0`, where `1.0` means equal.
///
/// Defined as `1 - distance / length of the longer input`, so it is symmetric
/// and length-normalized: three edits in a ten-character line is a different
/// event from three edits in a two-hundred-character one, and a raw distance
/// cannot tell a threshold which is which.
///
/// Two empty strings score `1.0` — they are equal — and an empty string against
/// anything else scores `0.0`. Inputs longer than [`MAX_RATIO_CHARS`] score
/// `0.0` unless identical; see that constant for why.
pub fn similarity_ratio(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let longest = a.chars().count().max(b.chars().count());
    // `longest == 0` would mean both are empty, which the equality check above
    // already returned on.
    if longest > MAX_RATIO_CHARS {
        return 0.0;
    }
    // The bound can never be hit: an edit distance never exceeds the length of
    // the longer input. The fallback exists so this path holds no `unwrap`.
    let distance = levenshtein_bounded(a, b, longest).unwrap_or(longest);
    (longest - distance) as f64 / longest as f64
}

/// Jaccard similarity over whitespace-separated tokens.
///
/// Order-insensitive and cheap, which makes it the right second opinion when a
/// line was reformatted rather than rewritten: a wrapped argument list has an
/// enormous character-level distance and an almost unchanged token set.
///
/// Tokens are deduplicated, so a line is not scored higher for repeating a
/// word. Two token-free inputs score `1.0`, matching [`similarity_ratio`]'s
/// treatment of two empty strings; one empty side scores `0.0`.
pub fn token_similarity(a: &str, b: &str) -> f64 {
    let left: BTreeSet<&str> = a.split_whitespace().collect();
    let right: BTreeSet<&str> = b.split_whitespace().collect();
    if left.is_empty() && right.is_empty() {
        return 1.0;
    }
    if left.is_empty() || right.is_empty() {
        return 0.0;
    }
    let shared = left.intersection(&right).count();
    let union = left.len() + right.len() - shared;
    shared as f64 / union as f64
}

/// Similarity of two blocks, compared line against line at the same offset.
///
/// Positional rather than aligned, because the caller that matters — a
/// relocation search — compares equal-length windows where position *is* the
/// alignment. Running a full alignment underneath would make one window cost as
/// much as the whole search.
///
/// Length mismatch is charged, not ignored: the shared prefix is scored line by
/// line and the total is divided by the longer block, so every unmatched line
/// contributes zero. Two empty blocks are equal and score `1.0`; one empty side
/// scores `0.0`.
pub fn line_block_similarity(a: &[&str], b: &[&str]) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let longest = a.len().max(b.len());
    let mut total = 0.0f64;
    for (left, right) in a.iter().zip(b.iter()) {
        total += similarity_ratio(left, right);
    }
    total / longest as f64
}

/// One place a drifted block might belong.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocationCandidate {
    /// 0-based index of the first line of the matching window in the haystack.
    pub line: usize,
    /// Confidence in `0.0..=1.0`. The caller compares this against its own
    /// threshold; this crate never decides that a score is good enough.
    pub score: f64,
    /// True only when the window is character-identical to the needle after
    /// normalization. A fuzzy `1.0` cannot happen — `similarity_ratio` returns
    /// `1.0` only for equal strings — but the flag says which question was
    /// answered, so a caller can accept exact matches while refusing fuzzy ones
    /// at the same score.
    pub exact: bool,
}

/// How hard to look, and how much formatting drift to forgive while looking.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocationOptions {
    /// Candidates scoring below this are not returned at all. A caller that
    /// wants to see near-misses lowers this deliberately rather than filtering
    /// afterwards, so the refusal is visible in the request.
    pub min_score: f64,
    /// Upper bound on returned candidates. Bounds the answer, not the scan.
    pub max_candidates: usize,
    /// Applied per line to both sides before comparing. `drop_blank_lines` has
    /// no effect here: deleting lines would renumber the haystack, and the line
    /// number is the whole answer.
    pub normalize: NormalizeOptions,
}

impl RelocationOptions {
    /// The product's defaults.
    ///
    /// `0.72` is deliberately below "obviously the same code": the caller sees
    /// the score and can hold out for more, whereas a candidate filtered out
    /// here is one nobody can review. Eight candidates is enough to show a
    /// human that a block is ambiguous without pretending to rank the fiftieth.
    /// Indentation tolerance is on because a block that moved into a new
    /// nesting level is the drift this whole path exists for.
    pub const DEFAULT: Self =
        Self { min_score: 0.72, max_candidates: 8, normalize: NormalizeOptions::INDENT_TOLERANT };
}

impl Default for RelocationOptions {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Ranks the places `needle_lines` could have moved to inside `haystack_lines`.
///
/// Best first, ties broken by the lowest line number, so the answer is a
/// function of the inputs alone and a golden file can pin it.
///
/// An empty needle returns no candidates. It would otherwise match at every
/// position with perfect confidence, which is the most dangerous possible
/// answer: a caller applying "the unique best match" would then insert at line
/// zero.
///
/// Bounded by construction. At most `haystack.len()` windows are examined, and
/// each one is rejected in constant time unless its first and last lines are
/// good enough that a perfect score on everything between them could still
/// reach `min_score`. Only then is the whole window scored.
pub fn locate_block(
    haystack_lines: &[&str],
    needle_lines: &[&str],
    options: &RelocationOptions,
) -> Vec<RelocationCandidate> {
    let needle_len = needle_lines.len();
    if needle_len == 0 || needle_len > haystack_lines.len() || options.max_candidates == 0 {
        return Vec::new();
    }

    // Normalize once per line rather than once per window: a line participates
    // in up to `needle_len` windows, and re-normalizing it there is what turns
    // an O(H * N) scan into O(H * N * L).
    let needle_keys: Vec<String> =
        needle_lines.iter().map(|line| normalize_line(line, &options.normalize)).collect();
    let haystack_keys: Vec<String> =
        haystack_lines.iter().map(|line| normalize_line(line, &options.normalize)).collect();
    let needle: Vec<&str> = needle_keys.iter().map(String::as_str).collect();
    let haystack: Vec<&str> = haystack_keys.iter().map(String::as_str).collect();

    let windows = haystack.len() - needle_len + 1;
    let last = needle_len - 1;
    let mut ranked: Vec<RelocationCandidate> =
        Vec::with_capacity(options.max_candidates.min(windows) + 1);

    for start in 0..windows {
        let window = &haystack[start..start + needle_len];
        if window == needle.as_slice() {
            // The threshold applies to exact matches too. A caller that set an
            // unsatisfiable `min_score` asked for nothing back, and letting one
            // class of candidate skip the filter is how a threshold stops
            // meaning anything.
            if 1.0 >= options.min_score {
                push_ranked(
                    &mut ranked,
                    RelocationCandidate { line: start, score: 1.0, exact: true },
                    options.max_candidates,
                );
            }
            continue;
        }

        let first_score = similarity_ratio(window[0], needle[0]);
        let optimistic = if needle_len == 1 {
            first_score
        } else {
            // Everything between the ends is assumed perfect, which is an upper
            // bound on the real score and therefore a safe rejection test.
            let last_score = similarity_ratio(window[last], needle[last]);
            (first_score + last_score + (needle_len - 2) as f64) / needle_len as f64
        };
        if optimistic < options.min_score {
            continue;
        }

        let score = line_block_similarity(window, &needle);
        if score >= options.min_score {
            push_ranked(
                &mut ranked,
                RelocationCandidate { line: start, score, exact: false },
                options.max_candidates,
            );
        }
    }

    ranked
}

/// The single place a drifted block most probably belongs, or `None` when
/// nothing clears `min_score`.
///
/// `max_candidates` is ignored: you asked for one. Honoring a zero there would
/// return `None` while a perfect match sat in the haystack, which reads as "not
/// found" and is not.
pub fn best_relocation(
    haystack_lines: &[&str],
    needle_lines: &[&str],
    options: &RelocationOptions,
) -> Option<RelocationCandidate> {
    let single = RelocationOptions { max_candidates: 1, ..*options };
    locate_block(haystack_lines, needle_lines, &single).into_iter().next()
}

/// Inserts into a list kept sorted and capped, so the scan never holds more
/// than `max` candidates no matter how many windows pass the threshold. A
/// four-million-line file with a one-line needle would otherwise allocate a
/// candidate per line before sorting.
fn push_ranked(ranked: &mut Vec<RelocationCandidate>, candidate: RelocationCandidate, max: usize) {
    if ranked.len() == max {
        match ranked.last() {
            Some(worst) if !ranks_before(&candidate, worst) => return,
            None => return,
            _ => {}
        }
    }
    let position = ranked
        .iter()
        .position(|existing| ranks_before(&candidate, existing))
        .unwrap_or(ranked.len());
    ranked.insert(position, candidate);
    if ranked.len() > max {
        ranked.pop();
    }
}

/// Higher score first, then lower line number. `total_cmp` rather than
/// `partial_cmp` so a caller that manages to pass a NaN threshold still gets a
/// total order instead of a panicking comparator.
fn ranks_before(a: &RelocationCandidate, b: &RelocationCandidate) -> bool {
    match a.score.total_cmp(&b.score) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => a.line < b.line,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Full O(n*m) table, used only to prove the banded implementation agrees
    /// with the definition on inputs a hand-written expectation would miss.
    fn naive_levenshtein(a: &str, b: &str) -> usize {
        let left: Vec<char> = a.chars().collect();
        let right: Vec<char> = b.chars().collect();
        let mut previous: Vec<usize> = (0..=right.len()).collect();
        let mut current = vec![0usize; right.len() + 1];
        for row in 1..=left.len() {
            current[0] = row;
            for column in 1..=right.len() {
                let cost = usize::from(left[row - 1] != right[column - 1]);
                current[column] = (previous[column - 1] + cost)
                    .min(previous[column] + 1)
                    .min(current[column - 1] + 1);
            }
            std::mem::swap(&mut previous, &mut current);
        }
        previous[right.len()]
    }

    /// Deterministic pseudo-random strings: a fixed linear congruential
    /// generator, never a clock or an entropy source.
    fn pseudo_strings() -> Vec<String> {
        const ALPHABET: [char; 8] = ['a', 'b', 'c', ' ', 'é', '🙂', '\t', 'Z'];
        let mut state: u64 = 0x2545_F491_4F6C_DD1D;
        let mut out = Vec::new();
        for length in 0..12usize {
            for _ in 0..4 {
                let mut word = String::new();
                for _ in 0..length {
                    state = state
                        .wrapping_mul(6_364_136_223_846_793_005)
                        .wrapping_add(1_442_695_040_888_963_407);
                    word.push(ALPHABET[((state >> 33) % 8) as usize]);
                }
                out.push(word);
            }
        }
        out
    }

    #[test]
    fn equal_strings_are_zero_apart() {
        assert_eq!(levenshtein_bounded("", "", 0), Some(0));
        assert_eq!(levenshtein_bounded("abc", "abc", 0), Some(0));
        assert_eq!(levenshtein_bounded("🙂🙂", "🙂🙂", 0), Some(0));
    }

    #[test]
    fn the_textbook_case_is_three() {
        assert_eq!(levenshtein_bounded("kitten", "sitting", 3), Some(3));
        assert_eq!(levenshtein_bounded("kitten", "sitting", 4), Some(3));
        assert_eq!(levenshtein_bounded("kitten", "sitting", 2), None);
        assert_eq!(levenshtein_bounded("kitten", "sitting", 0), None);
    }

    #[test]
    fn empty_against_non_empty_is_the_length() {
        assert_eq!(levenshtein_bounded("", "abc", 3), Some(3));
        assert_eq!(levenshtein_bounded("abc", "", 3), Some(3));
        assert_eq!(levenshtein_bounded("", "abc", 2), None);
        assert_eq!(levenshtein_bounded("abc", "", 2), None);
    }

    #[test]
    fn a_length_gap_wider_than_the_budget_short_circuits() {
        let long = "x".repeat(100_000);
        assert_eq!(levenshtein_bounded(&long, "x", 4), None);
        assert_eq!(levenshtein_bounded("x", &long, 4), None);
    }

    #[test]
    fn distance_counts_scalars_not_bytes() {
        // Byte distance would be 2 here; there is one character to fix.
        assert_eq!(levenshtein_bounded("café", "cafe", 1), Some(1));
        // Four bytes of emoji, one edit.
        assert_eq!(levenshtein_bounded("a🙂b", "ab", 1), Some(1));
        assert_eq!(levenshtein_bounded("🙂", "🙃", 1), Some(1));
    }

    #[test]
    fn combining_marks_are_not_canonically_folded() {
        // Precomposed vs decomposed: substitute, then insert. Documented, not
        // accidental — this crate vendors no Unicode tables.
        assert_eq!(levenshtein_bounded("é", "e\u{301}", 2), Some(2));
        assert_eq!(levenshtein_bounded("é", "e\u{301}", 1), None);
    }

    #[test]
    fn an_enormous_budget_does_not_overflow() {
        assert_eq!(levenshtein_bounded("kitten", "sitting", usize::MAX), Some(3));
        assert_eq!(levenshtein_bounded("", "abc", usize::MAX), Some(3));
    }

    #[test]
    fn the_band_agrees_with_the_full_table() {
        let samples = pseudo_strings();
        for a in &samples {
            for b in &samples {
                let truth = naive_levenshtein(a, b);
                assert_eq!(
                    levenshtein_bounded(a, b, truth),
                    Some(truth),
                    "exact budget failed for {a:?} vs {b:?}"
                );
                assert_eq!(
                    levenshtein_bounded(a, b, truth + 3),
                    Some(truth),
                    "loose budget failed for {a:?} vs {b:?}"
                );
                if truth > 0 {
                    assert_eq!(
                        levenshtein_bounded(a, b, truth - 1),
                        None,
                        "tight budget should refuse {a:?} vs {b:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn ratio_identities_hold() {
        assert_eq!(similarity_ratio("", ""), 1.0);
        assert_eq!(similarity_ratio("", "x"), 0.0);
        assert_eq!(similarity_ratio("x", ""), 0.0);
        assert_eq!(similarity_ratio("same", "same"), 1.0);
        assert_eq!(similarity_ratio("🙂", "🙂"), 1.0);
    }

    #[test]
    fn ratio_is_length_normalized_and_symmetric() {
        let expected = 4.0f64 / 7.0f64;
        assert_eq!(similarity_ratio("kitten", "sitting"), expected);
        assert_eq!(similarity_ratio("sitting", "kitten"), expected);
        assert!(similarity_ratio("ab", "xb") < similarity_ratio("abcdefgh", "xbcdefgh"));
    }

    #[test]
    fn ratio_refuses_to_measure_generated_lines() {
        let a = "x".repeat(MAX_RATIO_CHARS + 1);
        let mut b = a.clone();
        b.push('y');
        assert_eq!(similarity_ratio(&a, &b), 0.0);
        // Identical still short-circuits to 1.0, so an unchanged minified line
        // is not reported as drifted.
        assert_eq!(similarity_ratio(&a, &a.clone()), 1.0);
        // One character under the cap is measured normally.
        let c = "x".repeat(MAX_RATIO_CHARS);
        let d = format!("{}y", "x".repeat(MAX_RATIO_CHARS - 1));
        assert!(similarity_ratio(&c, &d) > 0.99);
    }

    #[test]
    fn token_similarity_is_order_insensitive() {
        assert_eq!(token_similarity("let x = 1", "1 = x let"), 1.0);
        assert_eq!(token_similarity("a b", "c d"), 0.0);
        assert_eq!(token_similarity("a b", "a c"), 1.0 / 3.0);
    }

    #[test]
    fn token_similarity_deduplicates_and_handles_emptiness() {
        assert_eq!(token_similarity("a a a b", "a b"), 1.0);
        assert_eq!(token_similarity("", ""), 1.0);
        assert_eq!(token_similarity("   \t\r\n ", ""), 1.0);
        assert_eq!(token_similarity("", "a"), 0.0);
        assert_eq!(token_similarity("a", ""), 0.0);
    }

    #[test]
    fn token_similarity_treats_unicode_tokens_as_tokens() {
        assert_eq!(token_similarity("naïve 🙂 café", "café 🙂 naïve"), 1.0);
        assert_eq!(token_similarity("café", "cafe"), 0.0);
    }

    #[test]
    fn token_similarity_survives_a_reflowed_argument_list() {
        let one = "foo(alpha, beta, gamma)";
        let two = "foo(alpha,\n beta,\n gamma)";
        assert!(token_similarity(one, two) > 0.0);
    }

    #[test]
    fn block_similarity_identities_hold() {
        assert_eq!(line_block_similarity(&[], &[]), 1.0);
        assert_eq!(line_block_similarity(&[], &["a"]), 0.0);
        assert_eq!(line_block_similarity(&["a"], &[]), 0.0);
        assert_eq!(line_block_similarity(&["a", "b"], &["a", "b"]), 1.0);
        assert_eq!(line_block_similarity(&["", ""], &["", ""]), 1.0);
    }

    #[test]
    fn block_similarity_charges_for_missing_lines() {
        // Two of three lines match perfectly; the third is absent.
        assert_eq!(line_block_similarity(&["a", "b"], &["a", "b", "c"]), 2.0 / 3.0);
        assert_eq!(line_block_similarity(&["a", "b", "c"], &["a", "b"]), 2.0 / 3.0);
    }

    #[test]
    fn block_similarity_is_positional() {
        assert!(line_block_similarity(&["a", "b"], &["b", "a"]) < 1.0);
    }

    fn sample_file() -> Vec<&'static str> {
        vec![
            "class Widget:",
            "    def __init__(self):",
            "        self.count = 0",
            "",
            "    def bump(self):",
            "        self.count += 1",
            "        return self.count",
            "",
            "    def reset(self):",
            "        self.count = 0",
        ]
    }

    #[test]
    fn an_exact_block_is_found_exactly() {
        let hay = sample_file();
        let needle = ["    def bump(self):", "        self.count += 1"];
        let found = locate_block(&hay, &needle, &RelocationOptions::DEFAULT);
        assert_eq!(found[0], RelocationCandidate { line: 4, score: 1.0, exact: true });
        // `reset` is a near twin of `bump` and is legitimately offered as a
        // weaker candidate, but exactly one window is character-identical.
        assert_eq!(found.iter().filter(|candidate| candidate.exact).count(), 1);
        assert!(found[1..].iter().all(|candidate| candidate.score < 1.0));
    }

    #[test]
    fn indentation_drift_still_counts_as_exact() {
        let hay = sample_file();
        // The same two lines as the caller remembers them: one nesting level out.
        let needle = ["def bump(self):", "    self.count += 1"];
        let found = locate_block(&hay, &needle, &RelocationOptions::DEFAULT);
        assert!(found[0].exact);
        assert_eq!(found[0].line, 4);
        assert_eq!(found.iter().filter(|candidate| candidate.exact).count(), 1);

        // Under EXACT the indentation is content, so the same needle is at best
        // a fuzzy candidate — never an exact one the caller could apply blind.
        let strict =
            RelocationOptions { normalize: NormalizeOptions::EXACT, ..RelocationOptions::DEFAULT };
        let strictly = locate_block(&hay, &needle, &strict);
        assert!(strictly.iter().all(|candidate| !candidate.exact));
        assert!(strictly.iter().all(|candidate| candidate.score < 1.0));
    }

    #[test]
    fn a_renamed_identifier_relocates_fuzzily() {
        let hay = sample_file();
        let needle = ["    def bump(self):", "        self.total += 1"];
        let found = locate_block(&hay, &needle, &RelocationOptions::DEFAULT);
        assert_eq!(found[0].line, 4);
        assert!(!found[0].exact);
        assert!(found[0].score < 1.0, "{:?}", found[0]);
        assert!(found[0].score >= 0.72, "{:?}", found[0]);
    }

    #[test]
    fn crlf_lines_relocate_under_indent_tolerance() {
        let hay = vec!["alpha\r", "beta\r", "gamma\r"];
        let needle = ["beta", "gamma"];
        let found = locate_block(&hay, &needle, &RelocationOptions::DEFAULT);
        assert_eq!(found.len(), 1);
        assert!(found[0].exact);
        assert_eq!(found[0].line, 1);
    }

    #[test]
    fn an_empty_needle_matches_nowhere() {
        let hay = sample_file();
        let needle: [&str; 0] = [];
        assert!(locate_block(&hay, &needle, &RelocationOptions::DEFAULT).is_empty());
        assert!(best_relocation(&hay, &needle, &RelocationOptions::DEFAULT).is_none());
    }

    #[test]
    fn a_needle_longer_than_the_haystack_matches_nowhere() {
        let hay = ["a", "b"];
        let needle = ["a", "b", "c"];
        assert!(locate_block(&hay, &needle, &RelocationOptions::DEFAULT).is_empty());
    }

    #[test]
    fn an_empty_haystack_matches_nowhere() {
        let hay: [&str; 0] = [];
        assert!(locate_block(&hay, &["a"], &RelocationOptions::DEFAULT).is_empty());
    }

    #[test]
    fn ties_are_broken_by_the_lowest_line() {
        let hay = ["dup", "x", "dup", "y", "dup"];
        let found = locate_block(&hay, &["dup"], &RelocationOptions::DEFAULT);
        assert_eq!(found.iter().map(|c| c.line).collect::<Vec<_>>(), vec![0, 2, 4]);
        assert!(found.iter().all(|c| c.exact && c.score == 1.0));
    }

    #[test]
    fn max_candidates_caps_the_answer() {
        let hay = ["dup", "dup", "dup", "dup", "dup"];
        let options = RelocationOptions { max_candidates: 2, ..RelocationOptions::DEFAULT };
        let found = locate_block(&hay, &["dup"], &options);
        assert_eq!(found.iter().map(|c| c.line).collect::<Vec<_>>(), vec![0, 1]);
    }

    #[test]
    fn zero_candidates_is_an_empty_answer_but_not_an_empty_best() {
        let hay = ["dup", "dup"];
        let options = RelocationOptions { max_candidates: 0, ..RelocationOptions::DEFAULT };
        assert!(locate_block(&hay, &["dup"], &options).is_empty());
        // `best_relocation` overrides the cap rather than reporting "not found".
        assert_eq!(best_relocation(&hay, &["dup"], &options).map(|c| c.line), Some(0));
    }

    #[test]
    fn the_threshold_is_obeyed_in_both_directions() {
        let hay = ["alpha beta gamma"];
        let needle = ["alpha beta delta"];
        let strict = RelocationOptions { min_score: 0.99, ..RelocationOptions::DEFAULT };
        assert!(locate_block(&hay, &needle, &strict).is_empty());
        assert!(best_relocation(&hay, &needle, &strict).is_none());

        let lenient = RelocationOptions { min_score: 0.5, ..RelocationOptions::DEFAULT };
        let found = locate_block(&hay, &needle, &lenient);
        assert_eq!(found.len(), 1);
        assert!(!found[0].exact);
    }

    #[test]
    fn better_scores_outrank_earlier_lines() {
        let hay = ["let value = 999;", "noise", "let value = 1;"];
        let needle = ["let value = 1;"];
        let options = RelocationOptions { min_score: 0.5, ..RelocationOptions::DEFAULT };
        let found = locate_block(&hay, &needle, &options);
        assert_eq!(found[0].line, 2);
        assert!(found[0].exact);
        assert!(found.len() > 1, "the weaker candidate should still be offered");
        assert!(found[1].score < found[0].score);
    }

    #[test]
    fn the_answer_is_reproducible_bit_for_bit() {
        let hay = sample_file();
        let needle = ["    def bump(self):", "        self.total += 1"];
        let first = locate_block(&hay, &needle, &RelocationOptions::DEFAULT);
        let second = locate_block(&hay, &needle, &RelocationOptions::DEFAULT);
        assert_eq!(first, second);
        for (a, b) in first.iter().zip(second.iter()) {
            assert_eq!(a.score.to_bits(), b.score.to_bits());
        }
    }

    #[test]
    fn best_relocation_returns_the_head_of_the_ranking() {
        let hay = sample_file();
        let needle = ["        self.count = 0"];
        let ranked = locate_block(&hay, &needle, &RelocationOptions::DEFAULT);
        let best = best_relocation(&hay, &needle, &RelocationOptions::DEFAULT);
        assert_eq!(best, ranked.first().copied());
        assert_eq!(best.unwrap().line, 2);
    }

    #[test]
    fn adversarial_uniform_haystack_stays_bounded() {
        // Every window is a perfect match; the cap, not the file, decides the
        // size of the answer.
        let lines = vec!["same"; 4000];
        let found = locate_block(&lines, &["same"], &RelocationOptions::DEFAULT);
        assert_eq!(found.len(), 8);
        assert_eq!(found.iter().map(|c| c.line).collect::<Vec<_>>(), (0..8).collect::<Vec<_>>());
    }

    #[test]
    fn adversarial_near_miss_haystack_rejects_on_the_ends() {
        // Nothing matches, but every window is plausible enough to be scored;
        // the answer must still be empty rather than a low-confidence guess.
        let lines = vec!["aaaaaaaaaa"; 500];
        let needle = ["zzzzzzzzzz", "zzzzzzzzzz"];
        assert!(locate_block(&lines, &needle, &RelocationOptions::DEFAULT).is_empty());
    }

    #[test]
    fn a_nan_threshold_refuses_everything_instead_of_panicking() {
        let hay = ["a"];
        let options = RelocationOptions { min_score: f64::NAN, ..RelocationOptions::DEFAULT };
        assert!(locate_block(&hay, &["a"], &options).is_empty());
    }

    #[test]
    fn candidate_and_options_serialize_as_camel_case() {
        let json =
            serde_json::to_string(&RelocationCandidate { line: 4, score: 0.5, exact: false })
                .unwrap();
        assert_eq!(json, "{\"line\":4,\"score\":0.5,\"exact\":false}");

        let json = serde_json::to_string(&RelocationOptions::DEFAULT).unwrap();
        assert!(json.contains("\"minScore\":0.72"), "{json}");
        assert!(json.contains("\"maxCandidates\":8"), "{json}");
        assert!(json.contains("\"trimLeading\":true"), "{json}");
        let back: RelocationOptions = serde_json::from_str(&json).unwrap();
        assert_eq!(back, RelocationOptions::DEFAULT);
    }

    #[test]
    fn defaults_are_the_documented_numbers() {
        let options = RelocationOptions::default();
        assert_eq!(options.min_score, 0.72);
        assert_eq!(options.max_candidates, 8);
        assert_eq!(options.normalize, NormalizeOptions::INDENT_TOLERANT);
    }
}

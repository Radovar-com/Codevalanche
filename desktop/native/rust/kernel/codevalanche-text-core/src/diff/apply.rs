//! Applying hunks to a target document: the stage where "the world moved" is
//! discovered.
//!
//! Parsing and applying are separate stages because they fail for opposite
//! reasons and need opposite responses. A [`crate::TextErrorCode::MalformedDiff`]
//! says the patch itself is garbage — retrying against a different file cannot
//! help, and the producer of the patch is at fault. A
//! [`crate::TextErrorCode::ContextMismatch`] says the patch is well-formed but
//! the file underneath it changed — the patch may well apply after a refresh,
//! and the *file* is what moved. Collapsing both into one failure forces the
//! caller to guess which one happened.
//!
//! ## This module never half-writes anything
//!
//! [`apply_hunks`] takes a `&str` and returns a `String`. It has no handle on a
//! file, and it does not stop at the first rejected hunk: it applies every hunk
//! it can, records what happened to each one in [`ApplyOutcome::applications`],
//! and hands the whole thing back. Whether a patch with three applied hunks and
//! one rejected hunk is written to disk is the caller's decision, made with
//! [`ApplyOutcome::is_clean`] in front of it.
//!
//! That split is deliberate. A function that applies what it can *directly to a
//! file* and then reports a partial failure is how a workspace gets corrupted:
//! the file is now neither the old revision nor the new one, no reviewer can
//! tell which hunks landed, and the natural recovery — re-running the patch —
//! now fails on the hunks that already succeeded. Deciding all-or-nothing is
//! cheap for a caller holding the returned `String`; recovering from a
//! half-written file is not.
//!
//! ## Why fuzz and offset exist at all
//!
//! A unified diff addresses lines by number, and line numbers are the first
//! thing an unrelated edit invalidates. Refusing every hunk whose stated line
//! drifted by one would make patches useless in a live workspace. So a hunk is
//! searched for near its stated position ([`ApplyOptions::max_offset_lines`]),
//! and optionally with its outermost context lines dropped
//! ([`ApplyOptions::max_fuzz_lines`]) — the classic `patch(1)` bargain. Both
//! knobs are recorded per hunk in the outcome, because "applied at offset 40
//! with fuzz 2" is a materially weaker claim than "applied exactly" and a
//! reviewer is entitled to see the difference. [`ApplyOptions::STRICT`] turns
//! both off for callers who would rather be told no.

use serde::{Deserialize, Serialize};

use crate::diff::hunk::{Hunk, HunkLineKind};
use crate::diff::unified::UnifiedDiff;
use crate::error::{TextError, TextErrorCode, TextResult};
use crate::limits::TextLimits;
use crate::lines::{join_lines, split_lines};

#[path = "apply_engine.rs"]
mod engine;

/// How much drift a patch is allowed to absorb before it is refused.
///
/// Every field widens what counts as a successful application, so every field
/// is a deliberate loosening of the guarantee the outcome carries. None of them
/// changes *what* is written — only *where* it is written and how hard the
/// search tried.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyOptions {
    /// How many leading and trailing context lines a hunk may drop in order to
    /// match. Fuzz is tried only after an exact match has failed at every
    /// permitted offset, because a hunk that matches with all its context is
    /// always the better answer.
    pub max_fuzz_lines: usize,
    /// How far from its stated position a hunk may be found, in lines, in
    /// either direction. This absorbs unrelated edits earlier in the file that
    /// the patch producer never saw.
    pub max_offset_lines: usize,
    /// Compare context and deleted lines with trailing whitespace stripped.
    /// Also makes a CRLF target match an LF patch, since the `\r` left on each
    /// line by LF-oriented splitting is trailing whitespace. Only the
    /// *comparison* loosens: a context line is written back exactly as the
    /// target had it, so a loose match never rewrites whitespace the patch did
    /// not ask to change.
    pub ignore_trailing_whitespace: bool,
    /// Apply the inverse patch: every deletion becomes an insertion and vice
    /// versa. This is how a patch is un-applied, and it is expressed as an
    /// option rather than a separate function so the caller cannot reverse the
    /// hunks and forget to reverse the line addressing with them.
    pub reverse: bool,
}

impl ApplyOptions {
    /// What an interactive apply uses: a couple of lines of fuzz and a wide
    /// offset window, matching `patch(1)`'s defaults closely enough that a
    /// patch which applies there applies here.
    pub const DEFAULT: Self = Self {
        max_fuzz_lines: 2,
        max_offset_lines: 200,
        ignore_trailing_whitespace: false,
        reverse: false,
    };

    /// Exact application only: the hunk matches at the line it names, with all
    /// its context, or it is rejected. This is the mode for a patch generated
    /// seconds ago against a baseline the caller believes is still current —
    /// there, drift is not something to absorb, it is the news.
    pub const STRICT: Self = Self {
        max_fuzz_lines: 0,
        max_offset_lines: 0,
        ignore_trailing_whitespace: false,
        reverse: false,
    };
}

impl Default for ApplyOptions {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// What became of one hunk.
///
/// A rejection is data, not an error: the other hunks still have outcomes worth
/// reporting, and a caller that gets `Err` for the whole patch learns nothing
/// about which part of the world moved. Only failures that make the *request*
/// unanswerable — a target over the limit, a diff over the hunk cap — come back
/// as `Err` from [`apply_hunks`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HunkApplication {
    /// The hunk was spliced in.
    #[serde(rename_all = "camelCase")]
    Applied {
        /// Index into the `hunks` slice that was passed in, so a caller can
        /// correlate the record with the hunk that produced it after any
        /// filtering.
        hunk_index: usize,
        /// 0-based index of the first line the splice replaced, in the buffer
        /// as it stood when this hunk ran — that is, with every earlier hunk
        /// already applied. With nonzero `fuzz` this is the first line *after*
        /// the dropped leading context.
        applied_at_line: usize,
        /// How far the hunk landed from where the preceding hunks predicted it
        /// would. Zero means the line numbering held; nonzero means the file
        /// drifted and the match was found by searching.
        offset: isize,
        /// How many leading and trailing context lines had to be dropped. Any
        /// nonzero value means part of the hunk's evidence was discarded to
        /// make it fit, which is worth surfacing to a human.
        fuzz: usize,
    },
    /// The hunk found no home and nothing was written for it.
    #[serde(rename_all = "camelCase")]
    Rejected {
        hunk_index: usize,
        /// Always [`TextErrorCode::ContextMismatch`] today. It is a field
        /// rather than an implied constant because a rejection reason is
        /// exactly the thing a caller branches on, and a future reason must not
        /// require every caller to re-read the docs to notice it exists.
        reason: TextErrorCode,
        /// Names the target line, what the hunk expected there, and what was
        /// actually found. Both texts are clipped so a minified or hostile line
        /// cannot turn one rejection into a megabyte of log.
        detail: String,
    },
}

impl HunkApplication {
    #[inline]
    pub const fn hunk_index(&self) -> usize {
        match self {
            Self::Applied { hunk_index, .. } | Self::Rejected { hunk_index, .. } => *hunk_index,
        }
    }

    #[inline]
    pub const fn is_applied(&self) -> bool {
        matches!(self, Self::Applied { .. })
    }
}

/// The result of applying a patch: the text that *would* be written, plus the
/// per-hunk record that says whether writing it is a good idea.
///
/// `text` is always a complete, consistent document — every hunk that applied
/// is in it and every hunk that did not is absent. It is never a partially
/// spliced intermediate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyOutcome {
    pub text: String,
    pub applications: Vec<HunkApplication>,
    pub applied: usize,
    pub rejected: usize,
}

impl ApplyOutcome {
    /// True when every hunk landed. The one predicate a caller should gate a
    /// write on: `text` is meaningful either way, but writing it when this is
    /// false commits a half-applied patch.
    #[inline]
    pub const fn is_clean(&self) -> bool {
        self.rejected == 0
    }
}

/// Applies `hunks` to `target` in order, returning the resulting text and a
/// record of what happened to each hunk.
///
/// Hunks are applied in the order given, and each one's search position is
/// shifted by the net line delta of the hunks that already applied. That is
/// what lets a three-hunk patch land when the first hunk inserts ten lines:
/// hunks two and three name positions in the *old* document, and without the
/// running delta they would be searched for ten lines too early.
///
/// A rejected hunk contributes nothing — not to the text, and not to the delta.
/// Later hunks are therefore still addressed correctly relative to the parts of
/// the patch that did apply.
///
/// Returns `Err` only when the request itself is out of bounds: a target above
/// [`TextLimits::max_document_bytes`] or [`TextLimits::max_lines`], a line above
/// [`TextLimits::max_line_bytes`], more hunks than [`TextLimits::max_hunks`], a
/// hunk payload above the line budget, or a *result* that would exceed the
/// document budget. Context mismatch is never an `Err`; it is a
/// [`HunkApplication::Rejected`] entry.
pub fn apply_hunks(
    target: &str,
    hunks: &[Hunk],
    options: &ApplyOptions,
    limits: &TextLimits,
) -> TextResult<ApplyOutcome> {
    engine::apply_hunks_with_eof(target, hunks, options, limits, None)
}

/// Applies a parsed unified diff to `target`.
///
/// The file headers are ignored on purpose: this function is given the target
/// text directly, so the paths in the diff are the *producer's* claim about
/// which file it was made from and cannot be checked here. A caller that wants
/// them enforced compares them itself, where it also knows what path the text
/// came from.
pub fn apply_unified_diff(
    target: &str,
    diff: &UnifiedDiff,
    options: &ApplyOptions,
    limits: &TextLimits,
) -> TextResult<ApplyOutcome> {
    let terminator = if options.reverse {
        !diff.no_newline_at_eof_old
    } else {
        !diff.no_newline_at_eof_new
    };
    engine::apply_hunks_with_eof(target, &diff.hunks, options, limits, Some(terminator))
}

/// Produces the hunk that undoes `hunk`.
///
/// Deletions become insertions, insertions become deletions, and the old and
/// new line spans trade places — all three, together. Swapping only the line
/// kinds would leave a hunk that inserts the right text at the wrong address,
/// which is worse than one that fails outright.
///
/// This is an involution: `reverse_hunk(&reverse_hunk(h)) == h` for every hunk,
/// which is the property that makes "apply, then un-apply" a safe round trip.
/// The hunk is cloned and mutated rather than rebuilt field by field, so any
/// metadata a `Hunk` carries beyond its spans and lines survives the reversal
/// instead of being silently reset to a default.
pub fn reverse_hunk(hunk: &Hunk) -> Hunk {
    let mut out = hunk.clone();
    out.old_lines = hunk.new_lines;
    out.new_lines = hunk.old_lines;
    for line in &mut out.lines {
        line.kind = match line.kind {
            HunkLineKind::Deleted => HunkLineKind::Inserted,
            HunkLineKind::Inserted => HunkLineKind::Deleted,
            HunkLineKind::Context => HunkLineKind::Context,
        };
    }
    out
}

/// A resolved landing site for one hunk.
struct Placement {
    at: usize,
    removed: usize,
    inserted: Vec<String>,
    offset: isize,
    fuzz: usize,
    tail_is_inserted: bool,
}

/// Finds where `hunk` fits in `lines`, honouring the offset window and then the
/// fuzz ladder. `None` means no candidate matched anywhere in the window.
fn place(lines: &[String], hunk: &Hunk, delta: i128, options: &ApplyOptions) -> Option<Placement> {
    let leading = hunk.lines.iter().take_while(|line| line.kind == HunkLineKind::Context).count();
    let trailing =
        hunk.lines.iter().rev().take_while(|line| line.kind == HunkLineKind::Context).count();
    let base = hunk.old_lines.start as i128 + delta;

    // Fuzz beyond the context a hunk actually has would retry an identical
    // search, so the ladder stops at the deeper of the two context runs.
    let ceiling = options.max_fuzz_lines.min(leading.max(trailing));
    for fuzz in 0..=ceiling {
        let lead = fuzz.min(leading);
        let trail = fuzz.min(trailing);
        if lead + trail >= hunk.lines.len() {
            // An all-context hunk can be eroded to nothing; matching nothing
            // everywhere is not evidence, so give up rather than "succeed".
            break;
        }
        let body = &hunk.lines[lead..hunk.lines.len() - trail];
        let expected: Vec<&str> = body
            .iter()
            .filter(|line| line.kind != HunkLineKind::Inserted)
            .map(|line| line.text.as_str())
            .collect();
        let predicted = base + lead as i128;
        if let Some(at) =
            find_position(lines, &expected, predicted, options.max_offset_lines, options)
        {
            // A context line is written back as the *target* had it, not as the
            // patch spelled it. Under `ignore_trailing_whitespace` the two can
            // differ, and taking the patch's spelling would smuggle a
            // whitespace rewrite of every context line into a hunk that claimed
            // to change one. Matching loosely and writing strictly is how a
            // one-line patch turns into a whole-file reformat.
            let mut inserted: Vec<String> = Vec::with_capacity(body.len());
            let mut cursor = at;
            for line in body {
                match line.kind {
                    HunkLineKind::Context => {
                        inserted.push(lines[cursor].clone());
                        cursor += 1;
                    }
                    HunkLineKind::Deleted => cursor += 1,
                    HunkLineKind::Inserted => inserted.push(line.text.clone()),
                }
            }
            return Some(Placement {
                at,
                removed: expected.len(),
                inserted,
                offset: clamp_to_isize(at as i128 - predicted),
                fuzz,
                tail_is_inserted: body
                    .last()
                    .is_some_and(|line| line.kind == HunkLineKind::Inserted),
            });
        }
    }
    None
}

/// Scans outward from `predicted` for a position where `expected` matches,
/// nearest first: the stated line, then +1, -1, +2, -2, and so on.
///
/// When the context matches at more than one place inside the window, the
/// nearest one wins and no ambiguity is reported. That is not a shortcut: a
/// unified diff is a *positional* format, and its hunk header is a claim about
/// where the change belongs. Repeated context is ordinary in real source — a
/// run of `}` lines, a repeated import block — and refusing every patch that
/// touches such a file would make the tool useless. The stated position is the
/// tie-break the format already provides.
///
/// The candidate range is intersected with the positions that can actually hold
/// `expected` before the walk starts. A hunk header naming line `usize::MAX`,
/// or a caller passing `max_offset_lines: usize::MAX`, therefore costs at most
/// one pass over the document rather than an astronomically long loop — the
/// arithmetic runs in `i128` so neither of those inputs can wrap.
fn find_position(
    lines: &[String],
    expected: &[&str],
    predicted: i128,
    window: usize,
    options: &ApplyOptions,
) -> Option<usize> {
    if expected.len() > lines.len() {
        return None;
    }
    let max_start = (lines.len() - expected.len()) as i128;
    let window = window as i128;
    let low = (predicted - window).max(0);
    let high = (predicted + window).min(max_start);
    if low > high {
        return None;
    }

    let mut up = predicted.clamp(low, high);
    let mut down = up - 1;
    loop {
        let take_up = if up > high {
            if down < low {
                return None;
            }
            false
        } else if down < low {
            true
        } else {
            // Ties go to the later line, which makes the walk +1, -1, +2, -2.
            (up - predicted).abs() <= (predicted - down).abs()
        };
        let candidate = if take_up { up } else { down };
        if matches_at(lines, expected, candidate as usize, options) {
            return Some(candidate as usize);
        }
        if take_up {
            up += 1;
        } else {
            down -= 1;
        }
    }
}

/// True when `expected` sits at `at` in `lines`.
fn matches_at(lines: &[String], expected: &[&str], at: usize, options: &ApplyOptions) -> bool {
    expected.iter().enumerate().all(|(offset, want)| same_line(&lines[at + offset], want, options))
}

#[inline]
fn same_line(found: &str, want: &str, options: &ApplyOptions) -> bool {
    if options.ignore_trailing_whitespace {
        found.trim_end() == want.trim_end()
    } else {
        found == want
    }
}

/// Explains a rejection in terms of the position the hunk claimed, which is the
/// only position a human reading the patch can see.
///
/// The report is taken at the stated line with full context — not at whichever
/// offset happened to get furthest — because "line 41 says X, the file says Y"
/// is actionable, while "the best of 401 attempted positions was 38% similar"
/// is not.
fn describe_mismatch(lines: &[String], hunk: &Hunk, delta: i128, options: &ApplyOptions) -> String {
    let expected: Vec<&str> = hunk
        .lines
        .iter()
        .filter(|line| line.kind != HunkLineKind::Inserted)
        .map(|line| line.text.as_str())
        .collect();
    let base = (hunk.old_lines.start as i128 + delta).clamp(0, lines.len() as i128) as usize;

    for (offset, want) in expected.iter().enumerate() {
        let index = base + offset;
        match lines.get(index) {
            None => {
                return format!(
                    "target line {} is past the end of a {}-line document; hunk expected {}",
                    index + 1,
                    lines.len(),
                    quote(want)
                );
            }
            Some(found) if !same_line(found, want, options) => {
                return format!(
                    "target line {}: expected {}, found {} (searched +/-{} lines from line {})",
                    index + 1,
                    quote(want),
                    quote(found),
                    options.max_offset_lines,
                    base + 1
                );
            }
            Some(_) => {}
        }
    }

    // Reachable when the stated position is legal but was outside the search
    // window — a large negative delta with `max_offset_lines: 0`, for instance.
    format!(
        "hunk claims line {} but no position within +/-{} lines matches its context",
        hunk.old_lines.start + 1,
        options.max_offset_lines
    )
}

/// Renders a line for a log message: quoted, control characters escaped, and
/// clipped to 200 source characters.
///
/// The clip is on characters, not bytes, so a multi-byte line cannot be cut
/// mid-scalar; the escaping is what keeps a line containing `\r` or a stray
/// control byte from rearranging the log around it. Both exist because the text
/// being quoted came from a file this process does not control.
fn quote(text: &str) -> String {
    const CLIP: usize = 200;
    let mut out = String::with_capacity(text.len().min(CLIP) + 2);
    out.push('"');
    for (seen, ch) in text.chars().enumerate() {
        if seen == CLIP {
            out.push_str("...");
            break;
        }
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            other if other.is_control() => out.push_str(&format!("\\u{{{:x}}}", other as u32)),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

/// Saturating `i128` -> `isize`, so a hunk header naming an absurd line number
/// reports a clipped offset instead of wrapping into a plausible-looking one.
#[inline]
fn clamp_to_isize(value: i128) -> isize {
    value.clamp(isize::MIN as i128, isize::MAX as i128) as isize
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::FileHeader;

    use crate::diff::hunk::{group_hunks, HunkLine};
    use crate::diff::myers::diff_lines;
    use crate::diff::unified::{format_unified_diff, parse_unified_diff, UnifiedDiff};
    use crate::diff::DiffOptions;
    use crate::span::LineSpan;

    const COMBINING: &str = "e\u{0301}"; // "e" + COMBINING ACUTE ACCENT
    const FAMILY: &str = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}";

    fn ctx(text: &str) -> HunkLine {
        HunkLine::new(HunkLineKind::Context, text)
    }

    fn del(text: &str) -> HunkLine {
        HunkLine::new(HunkLineKind::Deleted, text)
    }

    fn ins(text: &str) -> HunkLine {
        HunkLine::new(HunkLineKind::Inserted, text)
    }

    fn hunk(old: LineSpan, new: LineSpan, lines: Vec<HunkLine>) -> Hunk {
        Hunk { old_lines: old, new_lines: new, lines, section_heading: None }
    }

    fn apply(target: &str, hunks: &[Hunk]) -> ApplyOutcome {
        apply_hunks(target, hunks, &ApplyOptions::DEFAULT, &TextLimits::DEFAULT)
            .expect("default limits admit fixtures")
    }

    fn strict(target: &str, hunks: &[Hunk]) -> ApplyOutcome {
        apply_hunks(target, hunks, &ApplyOptions::STRICT, &TextLimits::DEFAULT)
            .expect("default limits admit fixtures")
    }

    /// old -> new through the whole subsystem: myers, grouping, serialization,
    /// parsing, application.
    fn round_trip(old: &str, new: &str) -> ApplyOutcome {
        let limits = TextLimits::DEFAULT;
        let old_lines = split_lines(old);
        let new_lines = split_lines(new);
        let (ops, _) = diff_lines(&old_lines, &new_lines, &limits).expect("diff fits limits");
        let hunks = group_hunks(&ops, &old_lines, &new_lines, &DiffOptions::DEFAULT, &limits)
            .expect("grouping fits limits");
        let text = format_unified_diff(&UnifiedDiff {
            header: FileHeader::new("a/subject", "b/subject"),
            hunks,
            no_newline_at_eof_old: !old.ends_with(0xA as char),
            no_newline_at_eof_new: !new.ends_with(0xA as char),
        });
        let parsed = parse_unified_diff(&text, &limits).expect("our own output parses");
        apply_hunks(old, &parsed.hunks, &ApplyOptions::DEFAULT, &limits).expect("apply fits limits")
    }

    fn rejection_detail(outcome: &ApplyOutcome, index: usize) -> &str {
        match &outcome.applications[index] {
            HunkApplication::Rejected { detail, .. } => detail,
            other => panic!("expected a rejection, got {other:?}"),
        }
    }

    // ---- happy path --------------------------------------------------------

    #[test]
    fn applies_a_single_hunk_at_the_stated_line() {
        let target = "alpha\nbravo\ncharlie\ndelta\n";
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("alpha"), del("bravo"), ins("BRAVO"), ctx("charlie")],
        )];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "alpha\nBRAVO\ncharlie\ndelta\n");
        assert!(outcome.is_clean());
        assert_eq!(outcome.applied, 1);
        assert_eq!(outcome.rejected, 0);
        assert_eq!(
            outcome.applications[0],
            HunkApplication::Applied { hunk_index: 0, applied_at_line: 0, offset: 0, fuzz: 0 }
        );
    }

    #[test]
    fn pure_insertion_hunk_needs_no_context() {
        let target = "a\nb\n";
        let hunks = [hunk(LineSpan::empty_at(1), LineSpan::new(1, 2), vec![ins("middle")])];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "a\nmiddle\nb\n");
        assert!(outcome.is_clean());
    }

    #[test]
    fn pure_deletion_hunk_removes_its_lines() {
        let target = "a\nb\nc\n";
        let hunks = [hunk(LineSpan::new(1, 2), LineSpan::empty_at(1), vec![del("b")])];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "a\nc\n");
    }

    #[test]
    fn no_hunks_returns_the_target_unchanged() {
        let outcome = apply("untouched\n", &[]);
        assert_eq!(outcome.text, "untouched\n");
        assert!(outcome.is_clean());
        assert_eq!(outcome.applied, 0);
        assert!(outcome.applications.is_empty());
    }

    // ---- empty input -------------------------------------------------------

    #[test]
    fn empty_target_with_no_hunks_stays_empty() {
        let outcome = apply("", &[]);
        assert_eq!(outcome.text, "");
    }

    #[test]
    fn patch_creates_a_document_from_an_empty_target() {
        let hunks =
            [hunk(LineSpan::empty_at(0), LineSpan::new(0, 2), vec![ins("first"), ins("second")])];
        let outcome = apply("", &hunks);
        assert_eq!(outcome.text, "first\nsecond\n");
        assert!(outcome.is_clean());
    }

    #[test]
    fn patch_empties_a_document_completely() {
        let hunks = [hunk(LineSpan::new(0, 2), LineSpan::empty_at(0), vec![del("a"), del("b")])];
        let outcome = apply("a\nb\n", &hunks);
        assert_eq!(outcome.text, "");
    }

    #[test]
    fn a_hunk_longer_than_the_target_is_rejected_not_panicked() {
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a"), ctx("b"), del("c"), ins("C")],
        )];
        let outcome = apply("a\n", &hunks);
        assert_eq!(outcome.rejected, 1);
        assert_eq!(outcome.text, "a\n");
    }

    // ---- ordering and delta ------------------------------------------------

    #[test]
    fn later_hunks_are_shifted_by_the_lines_earlier_hunks_added() {
        // Hunk 1 inserts ten lines; hunks 2 and 3 still name old-document
        // positions and must still land.
        let mut target = String::new();
        for index in 0..40 {
            target.push_str(&format!("line{index}\n"));
        }
        let inserted: Vec<HunkLine> = (0..10).map(|index| ins(&format!("new{index}"))).collect();
        let mut first = vec![ctx("line0")];
        first.extend(inserted);
        first.push(ctx("line1"));

        let hunks = [
            hunk(LineSpan::new(0, 2), LineSpan::new(0, 12), first),
            hunk(
                LineSpan::new(19, 22),
                LineSpan::new(29, 32),
                vec![ctx("line19"), del("line20"), ins("TWENTY"), ctx("line21")],
            ),
            hunk(
                LineSpan::new(37, 40),
                LineSpan::new(47, 50),
                vec![ctx("line37"), del("line38"), ins("THIRTY_EIGHT"), ctx("line39")],
            ),
        ];

        let outcome = strict(&target, &hunks);
        assert!(outcome.is_clean(), "{:?}", outcome.applications);
        let result: Vec<&str> = split_lines(&outcome.text);
        assert_eq!(result.len(), 50);
        assert_eq!(result[1], "new0");
        assert_eq!(result[10], "new9");
        assert_eq!(result[30], "TWENTY");
        assert_eq!(result[48], "THIRTY_EIGHT");
        for application in &outcome.applications {
            match application {
                HunkApplication::Applied { offset, fuzz, .. } => {
                    assert_eq!(*offset, 0);
                    assert_eq!(*fuzz, 0);
                }
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    #[test]
    fn deletions_shift_later_hunks_backwards() {
        let target = "a\nb\nc\nd\ne\nf\n";
        let hunks = [
            hunk(LineSpan::new(0, 2), LineSpan::new(0, 1), vec![del("a"), ctx("b")]),
            hunk(LineSpan::new(4, 6), LineSpan::new(3, 5), vec![del("e"), ins("E"), ctx("f")]),
        ];
        let outcome = strict(target, &hunks);
        assert!(outcome.is_clean(), "{:?}", outcome.applications);
        assert_eq!(outcome.text, "b\nc\nd\nE\nf\n");
        assert_eq!(outcome.applications[1].hunk_index(), 1);
    }

    #[test]
    fn a_rejected_hunk_does_not_disturb_the_hunks_after_it() {
        let target = "a\nb\nc\nd\n";
        let hunks = [
            hunk(LineSpan::new(0, 1), LineSpan::new(0, 1), vec![del("MISSING"), ins("X")]),
            hunk(LineSpan::new(2, 4), LineSpan::new(2, 4), vec![del("c"), ins("C"), ctx("d")]),
        ];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.applied, 1);
        assert_eq!(outcome.rejected, 1);
        assert!(!outcome.is_clean());
        assert_eq!(outcome.text, "a\nb\nC\nd\n");
        assert_eq!(outcome.applications[0].hunk_index(), 0);
        assert!(!outcome.applications[0].is_applied());
        assert!(outcome.applications[1].is_applied());
    }

    // ---- offset search -----------------------------------------------------

    #[test]
    fn a_drifted_hunk_is_found_by_searching_outward() {
        let target = "pre1\npre2\npre3\na\nb\nc\n";
        // The hunk claims line 0 but the block now starts at line 3.
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a"), del("b"), ins("B"), ctx("c")],
        )];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "pre1\npre2\npre3\na\nB\nc\n");
        assert_eq!(
            outcome.applications[0],
            HunkApplication::Applied { hunk_index: 0, applied_at_line: 3, offset: 3, fuzz: 0 }
        );
    }

    #[test]
    fn a_hunk_that_drifted_backwards_reports_a_negative_offset() {
        let target = "a\nb\nc\nfiller\nfiller\nfiller\n";
        let hunks = [hunk(
            LineSpan::new(3, 6),
            LineSpan::new(3, 6),
            vec![ctx("a"), del("b"), ins("B"), ctx("c")],
        )];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "a\nB\nc\nfiller\nfiller\nfiller\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, offset, .. } => {
                assert_eq!(applied_at_line, 0);
                assert_eq!(offset, -3);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn strict_mode_refuses_a_hunk_that_would_need_an_offset() {
        let target = "pre\na\nb\nc\n";
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a"), del("b"), ins("B"), ctx("c")],
        )];
        assert_eq!(strict(target, &hunks).rejected, 1);
        assert_eq!(apply(target, &hunks).applied, 1);
    }

    #[test]
    fn the_offset_window_is_a_hard_edge() {
        let mut target = String::new();
        for _ in 0..30 {
            target.push_str("filler\n");
        }
        target.push_str("a\nb\nc\n");
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a"), del("b"), ins("B"), ctx("c")],
        )];
        let inside = ApplyOptions { max_offset_lines: 30, ..ApplyOptions::DEFAULT };
        let outside = ApplyOptions { max_offset_lines: 29, ..ApplyOptions::DEFAULT };
        let limits = TextLimits::DEFAULT;
        assert_eq!(apply_hunks(&target, &hunks, &inside, &limits).unwrap().applied, 1);
        assert_eq!(apply_hunks(&target, &hunks, &outside, &limits).unwrap().rejected, 1);
    }

    #[test]
    fn ties_resolve_to_the_later_line_and_the_nearest_candidate_wins() {
        // "x\ny" occurs at 0, 4 and 8. The hunk claims line 4, so the two
        // equidistant alternatives are 0 and 8 and neither should be chosen.
        let target = "x\ny\np\nq\nx\ny\nr\ns\nx\ny\n";
        let hunks =
            [hunk(LineSpan::new(4, 6), LineSpan::new(4, 6), vec![ctx("x"), del("y"), ins("Y")])];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "x\ny\np\nq\nx\nY\nr\ns\nx\ny\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, offset, .. } => {
                assert_eq!(applied_at_line, 4);
                assert_eq!(offset, 0);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn equidistant_candidates_prefer_the_later_one() {
        // "dup" sits at lines 0 and 2; the hunk claims line 1, so +1 and -1 are
        // equally distant and the documented walk order takes +1.
        let target = "dup\nmid\ndup\n";
        let hunks = [hunk(LineSpan::new(1, 2), LineSpan::new(1, 2), vec![del("dup"), ins("DUP")])];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "dup\nmid\nDUP\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, offset, .. } => {
                assert_eq!(applied_at_line, 2);
                assert_eq!(offset, 1);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    // ---- fuzz --------------------------------------------------------------

    #[test]
    fn fuzz_drops_leading_context_that_no_longer_matches() {
        let target = "CHANGED\nb\nc\nd\n";
        let hunks = [hunk(
            LineSpan::new(0, 4),
            LineSpan::new(0, 4),
            vec![ctx("a"), ctx("b"), del("c"), ins("C"), ctx("d")],
        )];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "CHANGED\nb\nC\nd\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, offset, fuzz, .. } => {
                assert_eq!(fuzz, 1);
                assert_eq!(applied_at_line, 1);
                assert_eq!(offset, 0);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn fuzz_drops_trailing_context_that_no_longer_matches() {
        let target = "a\nb\nc\nCHANGED\n";
        let hunks = [hunk(
            LineSpan::new(0, 4),
            LineSpan::new(0, 4),
            vec![ctx("a"), ctx("b"), del("c"), ins("C"), ctx("d")],
        )];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "a\nb\nC\nCHANGED\n");
        match outcome.applications[0] {
            HunkApplication::Applied { fuzz, applied_at_line, .. } => {
                assert_eq!(fuzz, 1);
                // Fuzz is symmetric, so level 1 also drops the (still matching)
                // first context line and the spliced region starts one later.
                assert_eq!(applied_at_line, 1);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn fuzz_is_capped_and_a_hunk_beyond_the_cap_is_rejected() {
        let target = "X\nY\nc\nZ\nW\n";
        let hunks = [hunk(
            LineSpan::new(0, 5),
            LineSpan::new(0, 5),
            vec![ctx("a"), ctx("b"), del("c"), ins("C"), ctx("d"), ctx("e")],
        )];
        // Two leading and two trailing context lines are wrong; fuzz 2 rescues
        // it, the default fuzz 2 as well, and fuzz 1 does not.
        let limits = TextLimits::DEFAULT;
        let fuzz1 = ApplyOptions { max_fuzz_lines: 1, ..ApplyOptions::DEFAULT };
        assert_eq!(apply_hunks(target, &hunks, &fuzz1, &limits).unwrap().rejected, 1);
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "X\nY\nC\nZ\nW\n");
        match outcome.applications[0] {
            HunkApplication::Applied { fuzz, .. } => assert_eq!(fuzz, 2),
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_exact_match_is_preferred_over_a_fuzzy_one() {
        // The hunk matches exactly at line 4 and fuzzily at line 0. Exactness
        // wins even though the fuzzy candidate is nearer the stated line.
        let target = "WRONG\nb\nc\nd\na\nb\nc\nd\n";
        let hunks = [hunk(
            LineSpan::new(0, 4),
            LineSpan::new(0, 4),
            vec![ctx("a"), ctx("b"), del("c"), ins("C"), ctx("d")],
        )];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "WRONG\nb\nc\nd\na\nb\nC\nd\n");
        match outcome.applications[0] {
            HunkApplication::Applied { fuzz, applied_at_line, .. } => {
                assert_eq!(fuzz, 0);
                assert_eq!(applied_at_line, 4);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_all_context_hunk_is_not_eroded_into_a_free_match() {
        let target = "totally\ndifferent\n";
        let hunks = [hunk(LineSpan::new(0, 2), LineSpan::new(0, 2), vec![ctx("a"), ctx("b")])];
        let generous = ApplyOptions { max_fuzz_lines: 8, ..ApplyOptions::DEFAULT };
        let outcome = apply_hunks(target, &hunks, &generous, &TextLimits::DEFAULT).unwrap();
        assert_eq!(outcome.rejected, 1);
        assert_eq!(outcome.text, target);
    }

    // ---- reverse -----------------------------------------------------------

    #[test]
    fn reverse_hunk_is_an_involution() {
        let original = hunk(
            LineSpan::new(3, 7),
            LineSpan::new(3, 6),
            vec![ctx("a"), del("b"), del("c"), ins("B"), ctx("d")],
        );
        let once = reverse_hunk(&original);
        assert_ne!(once, original);
        assert_eq!(reverse_hunk(&once), original);
        assert_eq!(once.old_lines, original.new_lines);
        assert_eq!(once.new_lines, original.old_lines);
        assert_eq!(once.lines[1].kind, HunkLineKind::Inserted);
        assert_eq!(once.lines[3].kind, HunkLineKind::Deleted);
        assert_eq!(once.lines[0].kind, HunkLineKind::Context);
    }

    #[test]
    fn reversing_an_empty_hunk_is_also_an_involution() {
        let empty = hunk(LineSpan::empty_at(0), LineSpan::empty_at(0), Vec::new());
        assert_eq!(reverse_hunk(&reverse_hunk(&empty)), empty);
    }

    #[test]
    fn reverse_option_un_applies_a_patch() {
        let old = "alpha\nbravo\ncharlie\n";
        let new = "alpha\nBRAVO\ncharlie\n";
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("alpha"), del("bravo"), ins("BRAVO"), ctx("charlie")],
        )];
        let forward = apply(old, &hunks);
        assert_eq!(forward.text, new);

        let options = ApplyOptions { reverse: true, ..ApplyOptions::DEFAULT };
        let back = apply_hunks(new, &hunks, &options, &TextLimits::DEFAULT).unwrap();
        assert!(back.is_clean());
        assert_eq!(back.text, old);
    }

    #[test]
    fn reverse_uses_the_new_side_addressing() {
        // Hunk 1 of the forward patch inserts two lines, so in the *new*
        // document hunk 2 sits two lines later. Reverse application must use
        // that addressing, and STRICT proves it did: no offset was permitted.
        let old = "a\nb\nc\nd\ne\nf\n";
        let hunks = [
            hunk(LineSpan::new(0, 1), LineSpan::new(0, 3), vec![ctx("a"), ins("a1"), ins("a2")]),
            hunk(LineSpan::new(4, 6), LineSpan::new(6, 8), vec![del("e"), ins("E"), ctx("f")]),
        ];
        let forward = strict(old, &hunks);
        assert!(forward.is_clean(), "{:?}", forward.applications);
        assert_eq!(forward.text, "a\na1\na2\nb\nc\nd\nE\nf\n");

        let options = ApplyOptions { reverse: true, ..ApplyOptions::STRICT };
        let back = apply_hunks(&forward.text, &hunks, &options, &TextLimits::DEFAULT).unwrap();
        assert!(back.is_clean(), "{:?}", back.applications);
        assert_eq!(back.text, old);
    }

    // ---- rejection detail --------------------------------------------------

    #[test]
    fn rejection_names_the_line_and_both_texts() {
        let target = "a\nSOMETHING ELSE\nc\n";
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a"), del("b"), ins("B"), ctx("c")],
        )];
        let outcome = strict(target, &hunks);
        let detail = rejection_detail(&outcome, 0);
        assert!(detail.contains("target line 2"), "{detail}");
        assert!(detail.contains("\"b\""), "{detail}");
        assert!(detail.contains("\"SOMETHING ELSE\""), "{detail}");
        match &outcome.applications[0] {
            HunkApplication::Rejected { reason, .. } => {
                assert_eq!(*reason, TextErrorCode::ContextMismatch);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn rejection_past_the_end_says_so() {
        let hunks = [hunk(
            LineSpan::new(10, 12),
            LineSpan::new(10, 12),
            vec![ctx("x"), del("y"), ins("Y")],
        )];
        let outcome = strict("a\nb\n", &hunks);
        let detail = rejection_detail(&outcome, 0);
        assert!(detail.contains("past the end"), "{detail}");
        assert!(detail.contains("2-line document"), "{detail}");
    }

    #[test]
    fn a_hostile_line_cannot_blow_up_the_rejection_detail() {
        let hostile: String = "\u{1F600}".repeat(50_000);
        let target = format!("{hostile}\n");
        let hunks = [hunk(
            LineSpan::new(0, 1),
            LineSpan::new(0, 1),
            vec![del("expected"), ins("replacement")],
        )];
        let outcome = strict(&target, &hunks);
        let detail = rejection_detail(&outcome, 0);
        assert!(detail.len() < 2_000, "detail was {} bytes", detail.len());
        assert!(detail.contains("..."), "{detail}");
        // Clipping happens on characters, so the quoted text stays valid UTF-8
        // and never splits a scalar.
        assert!(detail.contains('\u{1F600}'));
    }

    #[test]
    fn control_characters_are_escaped_in_the_detail() {
        let target = "before\ttab\rcarriage\n";
        let hunks = [hunk(LineSpan::new(0, 1), LineSpan::new(0, 1), vec![del("nope"), ins("x")])];
        let detail = strict(target, &hunks).applications[0].clone();
        let HunkApplication::Rejected { detail, .. } = detail else {
            panic!("expected rejection");
        };
        assert!(detail.contains("\\t"), "{detail}");
        assert!(detail.contains("\\r"), "{detail}");
        assert!(!detail.contains('\r'), "{detail}");
    }

    #[test]
    fn a_hunk_with_no_matchable_context_reports_the_window_it_searched() {
        // A pure insertion has nothing to compare, so the rejection cannot name
        // a mismatching line; it names the claimed position and the window
        // instead. STRICT is what makes this unreachable: the claimed line is
        // past the end and no offset is permitted.
        let hunks = [hunk(LineSpan::empty_at(9), LineSpan::new(9, 10), vec![ins("z")])];
        let outcome = strict("a\nb\n", &hunks);
        let detail = rejection_detail(&outcome, 0);
        assert!(detail.contains("claims line 10"), "{detail}");
        assert!(detail.contains("+/-0 lines"), "{detail}");
    }

    #[test]
    fn an_empty_hunk_is_rejected_rather_than_counted_as_applied() {
        let hunks = [hunk(LineSpan::empty_at(0), LineSpan::empty_at(0), Vec::new())];
        let outcome = apply("a\n", &hunks);
        assert_eq!(outcome.rejected, 1);
        assert_eq!(outcome.applied, 0);
        assert_eq!(outcome.text, "a\n");
    }

    #[test]
    fn a_quoted_line_with_quotes_and_backslashes_stays_readable() {
        assert_eq!(quote(r#"say "hi"\"#), r#""say \"hi\"\\""#);
        assert_eq!(quote("\u{7}"), "\"\\u{7}\"");
    }

    // ---- whitespace and CRLF ----------------------------------------------

    #[test]
    fn trailing_whitespace_is_significant_by_default() {
        let target = "a  \nb\n";
        let hunks =
            [hunk(LineSpan::new(0, 2), LineSpan::new(0, 2), vec![ctx("a"), del("b"), ins("B")])];
        assert_eq!(strict(target, &hunks).rejected, 1);
    }

    #[test]
    fn ignore_trailing_whitespace_lets_the_hunk_land() {
        let target = "a  \nb\n";
        let hunks =
            [hunk(LineSpan::new(0, 2), LineSpan::new(0, 2), vec![ctx("a"), del("b"), ins("B")])];
        let options = ApplyOptions { ignore_trailing_whitespace: true, ..ApplyOptions::STRICT };
        let outcome = apply_hunks(target, &hunks, &options, &TextLimits::DEFAULT).unwrap();
        assert!(outcome.is_clean());
        // The context line keeps the target's trailing spaces; only the line the
        // patch actually replaced takes the patch's text.
        assert_eq!(outcome.text, "a  \nB\n");
    }

    #[test]
    fn a_crlf_target_rejects_an_lf_patch_under_strict_comparison() {
        // Line splitting is LF-oriented, so each CRLF line keeps its `\r`.
        let target = "a\r\nb\r\nc\r\n";
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a"), del("b"), ins("B"), ctx("c")],
        )];
        assert_eq!(strict(target, &hunks).rejected, 1);
    }

    #[test]
    fn a_crlf_target_accepts_an_lf_patch_when_trailing_whitespace_is_ignored() {
        let target = "a\r\nb\r\nc\r\n";
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a"), del("b"), ins("B"), ctx("c")],
        )];
        let options = ApplyOptions { ignore_trailing_whitespace: true, ..ApplyOptions::STRICT };
        let outcome = apply_hunks(target, &hunks, &options, &TextLimits::DEFAULT).unwrap();
        assert!(outcome.is_clean());
        // The untouched context keeps its CRLF; only the replaced line takes the
        // patch's spelling, which here carries no `\r`.
        assert_eq!(outcome.text, "a\r\nB\nc\r\n");
    }

    #[test]
    fn a_crlf_patch_applies_to_a_crlf_target_exactly() {
        let target = "a\r\nb\r\nc\r\n";
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("a\r"), del("b\r"), ins("B\r"), ctx("c\r")],
        )];
        let outcome = strict(target, &hunks);
        assert!(outcome.is_clean());
        assert_eq!(outcome.text, "a\r\nB\r\nc\r\n");
    }

    // ---- Unicode -----------------------------------------------------------

    #[test]
    fn multi_byte_and_combining_lines_apply_byte_exactly() {
        let target = format!("caf{COMBINING}\nna\u{ef}ve\n{FAMILY}\n");
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![
                ctx(&format!("caf{COMBINING}")),
                del("na\u{ef}ve"),
                ins("na\u{ef}vet\u{e9}"),
                ctx(FAMILY),
            ],
        )];
        let outcome = strict(&target, &hunks);
        assert!(outcome.is_clean(), "{:?}", outcome.applications);
        assert_eq!(outcome.text, format!("caf{COMBINING}\nna\u{ef}vet\u{e9}\n{FAMILY}\n"));
    }

    #[test]
    fn a_precomposed_line_does_not_match_its_decomposed_twin() {
        // "é" as one scalar is not "e" + combining acute. Comparing bytes is the
        // documented contract; a patch must not silently rewrite a normalization
        // form the author chose.
        let target = "caf\u{e9}\nnext\n";
        let hunks = [hunk(
            LineSpan::new(0, 2),
            LineSpan::new(0, 2),
            vec![ctx(&format!("caf{COMBINING}")), del("next"), ins("NEXT")],
        )];
        assert_eq!(strict(target, &hunks).rejected, 1);
    }

    #[test]
    fn emoji_lines_survive_a_fuzzy_application() {
        let target = format!("MOVED\n{FAMILY}\ntail\n");
        let hunks = [hunk(
            LineSpan::new(0, 3),
            LineSpan::new(0, 3),
            vec![ctx("head"), del(FAMILY), ins("\u{1F980}"), ctx("tail")],
        )];
        let outcome = apply(&target, &hunks);
        assert_eq!(outcome.text, "MOVED\n\u{1F980}\ntail\n");
        match outcome.applications[0] {
            HunkApplication::Applied { fuzz, .. } => assert_eq!(fuzz, 1),
            ref other => panic!("unexpected {other:?}"),
        }
    }

    // ---- final newline -----------------------------------------------------

    #[test]
    fn an_unterminated_target_stays_unterminated_when_the_tail_is_context() {
        let target = "a\nb";
        let hunks =
            [hunk(LineSpan::new(0, 2), LineSpan::new(0, 2), vec![del("a"), ins("A"), ctx("b")])];
        assert_eq!(strict(target, &hunks).text, "A\nb");
    }

    #[test]
    fn a_patch_that_supplies_the_last_line_terminates_the_document() {
        let target = "a\nb";
        let hunks = [hunk(LineSpan::new(1, 2), LineSpan::new(1, 3), vec![ctx("b"), ins("c")])];
        assert_eq!(strict(target, &hunks).text, "a\nb\nc\n");
    }

    #[test]
    fn a_terminated_target_stays_terminated() {
        let target = "a\nb\n";
        let hunks = [hunk(LineSpan::new(0, 1), LineSpan::new(0, 1), vec![del("a"), ins("A")])];
        assert_eq!(strict(target, &hunks).text, "A\nb\n");
    }

    // ---- boundaries --------------------------------------------------------

    #[test]
    fn a_hunk_at_the_very_first_line_applies() {
        let target = "first\nsecond\n";
        let hunks =
            [hunk(LineSpan::new(0, 1), LineSpan::new(0, 1), vec![del("first"), ins("FIRST")])];
        assert_eq!(strict(target, &hunks).text, "FIRST\nsecond\n");
    }

    #[test]
    fn a_hunk_at_the_very_last_line_applies() {
        let target = "first\nsecond\n";
        let hunks =
            [hunk(LineSpan::new(1, 2), LineSpan::new(1, 2), vec![del("second"), ins("SECOND")])];
        let outcome = strict(target, &hunks);
        assert_eq!(outcome.text, "first\nSECOND\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, .. } => assert_eq!(applied_at_line, 1),
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_append_at_the_end_of_the_document_applies() {
        let target = "a\nb\n";
        let hunks = [hunk(LineSpan::empty_at(2), LineSpan::new(2, 3), vec![ins("c")])];
        let outcome = strict(target, &hunks);
        assert_eq!(outcome.text, "a\nb\nc\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, offset, .. } => {
                assert_eq!(applied_at_line, 2);
                assert_eq!(offset, 0);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_insertion_past_the_end_is_pulled_back_to_the_last_legal_position() {
        // The claimed line does not exist, but an empty context matches at the
        // end of the document, which is within the default offset window.
        let target = "a\n";
        let hunks = [hunk(LineSpan::empty_at(9), LineSpan::new(9, 10), vec![ins("z")])];
        let outcome = apply(target, &hunks);
        assert_eq!(outcome.text, "a\nz\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, offset, .. } => {
                assert_eq!(applied_at_line, 1);
                assert_eq!(offset, -8);
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_context_run_reaching_exactly_to_the_end_matches() {
        let target = "a\nb\nc\n";
        let hunks =
            [hunk(LineSpan::new(1, 3), LineSpan::new(1, 3), vec![ctx("b"), del("c"), ins("C")])];
        assert_eq!(strict(target, &hunks).text, "a\nb\nC\n");
    }

    #[test]
    fn an_absurd_hunk_header_neither_panics_nor_wraps() {
        let target = "a\nb\n";
        let hunks = [hunk(
            LineSpan::new(usize::MAX, usize::MAX),
            LineSpan::new(usize::MAX, usize::MAX),
            vec![del("a"), ins("A")],
        )];
        let wide = ApplyOptions { max_offset_lines: usize::MAX, ..ApplyOptions::DEFAULT };
        let outcome = apply_hunks(target, &hunks, &wide, &TextLimits::DEFAULT).unwrap();
        assert_eq!(outcome.text, "A\nb\n");
        match outcome.applications[0] {
            HunkApplication::Applied { applied_at_line, offset, .. } => {
                assert_eq!(applied_at_line, 0);
                assert!(offset < 0, "offset should be hugely negative, was {offset}");
            }
            ref other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_absurd_hunk_header_is_rejected_under_a_normal_window() {
        let hunks = [hunk(
            LineSpan::new(usize::MAX, usize::MAX),
            LineSpan::new(usize::MAX, usize::MAX),
            vec![del("a"), ins("A")],
        )];
        assert_eq!(apply("a\nb\n", &hunks).rejected, 1);
    }

    // ---- limits ------------------------------------------------------------

    #[test]
    fn a_target_over_the_document_budget_is_refused() {
        let target = "x\n".repeat(4096);
        let error = apply_hunks(&target, &[], &ApplyOptions::DEFAULT, &TextLimits::TINY)
            .expect_err("8192 bytes is over the tiny budget");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("document"), "{}", error.detail);
    }

    #[test]
    fn a_target_over_the_line_budget_is_refused() {
        let limits = TextLimits { max_document_bytes: 1 << 20, ..TextLimits::TINY };
        let target = "x\n".repeat(300);
        let error = apply_hunks(&target, &[], &ApplyOptions::DEFAULT, &limits)
            .expect_err("300 lines is over the tiny budget of 256");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("lines"), "{}", error.detail);
    }

    #[test]
    fn a_single_overlong_line_is_refused() {
        let limits = TextLimits { max_document_bytes: 1 << 20, ..TextLimits::TINY };
        let target = format!("{}\n", "x".repeat(2000));
        let error = apply_hunks(&target, &[], &ApplyOptions::DEFAULT, &limits)
            .expect_err("2000 bytes is over the tiny line budget");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert_eq!(error.line, Some(1));
    }

    #[test]
    fn too_many_hunks_is_refused_before_any_work() {
        let hunks: Vec<Hunk> = (0..9)
            .map(|index| {
                hunk(
                    LineSpan::new(index, index + 1),
                    LineSpan::new(index, index + 1),
                    vec![del("a"), ins("b")],
                )
            })
            .collect();
        let error = apply_hunks("a\n", &hunks, &ApplyOptions::DEFAULT, &TextLimits::TINY)
            .expect_err("9 hunks is over the tiny cap of 8");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("hunks"), "{}", error.detail);
    }

    #[test]
    fn a_hunk_payload_over_the_line_budget_is_refused() {
        let lines: Vec<HunkLine> = (0..300).map(|_| ins("x")).collect();
        let hunks = [hunk(LineSpan::empty_at(0), LineSpan::new(0, 300), lines)];
        let error = apply_hunks("a\n", &hunks, &ApplyOptions::DEFAULT, &TextLimits::TINY)
            .expect_err("300 patch lines is over the tiny budget of 256");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("carries"), "{}", error.detail);
    }

    #[test]
    fn a_hunk_line_over_the_line_byte_budget_is_refused() {
        let hunks =
            [hunk(LineSpan::empty_at(0), LineSpan::new(0, 1), vec![ins(&"x".repeat(2000))])];
        let error = apply_hunks("a\n", &hunks, &ApplyOptions::DEFAULT, &TextLimits::TINY)
            .expect_err("a 2000-byte patch line is over the tiny budget");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn a_result_that_would_exceed_the_document_budget_is_refused() {
        let limits = TextLimits { max_document_bytes: 64, ..TextLimits::TINY };
        let lines: Vec<HunkLine> = (0..40).map(|_| ins("padding")).collect();
        let hunks = [hunk(LineSpan::empty_at(0), LineSpan::new(0, 40), lines)];
        let error = apply_hunks("a\n", &hunks, &ApplyOptions::DEFAULT, &limits)
            .expect_err("the grown document is over the budget");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    // ---- serde -------------------------------------------------------------

    #[test]
    fn the_wire_shape_is_camel_case_and_tagged() {
        let outcome = ApplyOutcome {
            text: "x\n".to_owned(),
            applications: vec![
                HunkApplication::Applied { hunk_index: 0, applied_at_line: 4, offset: -2, fuzz: 1 },
                HunkApplication::Rejected {
                    hunk_index: 1,
                    reason: TextErrorCode::ContextMismatch,
                    detail: "nope".to_owned(),
                },
            ],
            applied: 1,
            rejected: 1,
        };
        let json = serde_json::to_string(&outcome).expect("outcome serializes");
        assert!(json.contains(r#""status":"applied""#), "{json}");
        assert!(json.contains(r#""hunkIndex":0"#), "{json}");
        assert!(json.contains(r#""appliedAtLine":4"#), "{json}");
        assert!(json.contains(r#""status":"rejected""#), "{json}");
        assert!(json.contains(r#""reason":"context_mismatch""#), "{json}");
        let back: ApplyOutcome = serde_json::from_str(&json).expect("outcome round-trips");
        assert_eq!(back, outcome);

        let options = serde_json::to_string(&ApplyOptions::DEFAULT).expect("options serialize");
        assert!(options.contains(r#""maxFuzzLines":2"#), "{options}");
        assert!(options.contains(r#""maxOffsetLines":200"#), "{options}");
        assert!(options.contains(r#""ignoreTrailingWhitespace":false"#), "{options}");
        assert!(options.contains(r#""reverse":false"#), "{options}");
    }

    #[test]
    fn strict_is_all_zeros() {
        assert_eq!(
            ApplyOptions::STRICT,
            ApplyOptions {
                max_fuzz_lines: 0,
                max_offset_lines: 0,
                ignore_trailing_whitespace: false,
                reverse: false
            }
        );
        assert_eq!(ApplyOptions::default(), ApplyOptions::DEFAULT);
    }

    // ---- apply_unified_diff ------------------------------------------------

    #[test]
    fn apply_unified_diff_uses_the_hunks_and_ignores_the_headers() {
        let text = "--- a/old.txt\n+++ b/new.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n";
        let diff = parse_unified_diff(text, &TextLimits::DEFAULT).expect("fixture parses");
        let outcome =
            apply_unified_diff("a\nb\nc\n", &diff, &ApplyOptions::STRICT, &TextLimits::DEFAULT)
                .expect("apply fits limits");
        assert!(outcome.is_clean());
        assert_eq!(outcome.text, "a\nB\nc\n");
    }

    // ---- end-to-end acceptance --------------------------------------------

    #[test]
    fn the_whole_pipeline_reproduces_new_from_old() {
        let block: String = (0..50).map(|index| format!("line {index}\n")).collect();
        let mut edited = block.clone();
        edited.push_str("appended\n");
        let shuffled: String =
            (0..50)
                .map(|index| {
                    if index % 7 == 0 {
                        format!("EDIT {index}\n")
                    } else {
                        format!("line {index}\n")
                    }
                })
                .collect();

        let pairs: Vec<(String, String)> = vec![
            // 1. identical
            ("a\nb\nc\n".into(), "a\nb\nc\n".into()),
            // 2. single substitution
            ("a\nb\nc\n".into(), "a\nB\nc\n".into()),
            // 3. leading insertion
            ("a\nb\n".into(), "zero\na\nb\n".into()),
            // 4. trailing insertion
            ("a\nb\n".into(), "a\nb\nc\n".into()),
            // 5. leading deletion
            ("a\nb\nc\n".into(), "b\nc\n".into()),
            // 6. trailing deletion
            ("a\nb\nc\n".into(), "a\nb\n".into()),
            // 7. empty to content
            ("".into(), "brand\nnew\n".into()),
            // 8. content to empty
            ("gone\naway\n".into(), "".into()),
            // 9. whole-file replacement
            ("x\ny\nz\n".into(), "p\nq\nr\n".into()),
            // 10. two distant edits, one hunk each
            (block.clone(), shuffled.clone()),
            // 11. append to a long block
            (block.clone(), edited.clone()),
            // 12. remove from the middle of a long block
            (block.clone(), block.replace("line 25\n", "")),
            // 13. duplicate lines everywhere
            ("d\nd\nd\nd\n".into(), "d\nd\nX\nd\nd\n".into()),
            // 14. blank lines
            ("\n\n\n".into(), "\na\n\n".into()),
            // 15. unicode edit
            (format!("caf{COMBINING}\n{FAMILY}\n"), format!("caf\u{e9}\n{FAMILY}\n\u{1F980}\n")),
            // 16. CRLF preserved on both sides
            ("a\r\nb\r\nc\r\n".into(), "a\r\nB\r\nc\r\n".into()),
            // 17. CRLF to LF conversion, every line changed
            ("a\r\nb\r\n".into(), "a\nb\n".into()),
            // 18. unterminated on both sides
            ("a\nb\nc".into(), "a\nB\nc".into()),
            // 19. unterminated target gaining a terminated tail
            ("a\nb".into(), "a\nb\nc\n".into()),
            // 20. single line to single line
            ("only\n".into(), "lonely\n".into()),
            // 21. indentation-only change
            ("  a\n  b\n".into(), "\ta\n\tb\n".into()),
            // 22. block move
            ("1\n2\n3\n4\n5\n6\n".into(), "4\n5\n6\n1\n2\n3\n".into()),
            // 23. adjacent hunks that grouping may merge
            ("a\nb\nc\nd\ne\nf\ng\n".into(), "a\nB\nc\nd\ne\nF\ng\n".into()),
            // 24. long line
            (format!("{}\nnext\n", "z".repeat(4000)), format!("{}\nnext\n", "y".repeat(4000))),
            // 25. tabs and trailing whitespace are content
            ("a  \nb\t\n".into(), "a\nb\n".into()),
        ];
        assert!(pairs.len() >= 20);

        for (index, (old, new)) in pairs.iter().enumerate() {
            let outcome = round_trip(old, new);
            assert!(
                outcome.is_clean(),
                "pair {} left rejections: {:?}",
                index + 1,
                outcome.applications
            );
            assert_eq!(outcome.text, *new, "pair {} did not reproduce new", index + 1);
        }
    }

    #[test]
    fn the_pipeline_round_trip_also_reverses() {
        let old = "a\nb\nc\nd\ne\nf\ng\nh\n";
        let new = "a\nB\nc\nd\ne\nF\ng\nh\nI\n";
        let limits = TextLimits::DEFAULT;
        let old_lines = split_lines(old);
        let new_lines = split_lines(new);
        let (ops, _) = diff_lines(&old_lines, &new_lines, &limits).unwrap();
        let hunks =
            group_hunks(&ops, &old_lines, &new_lines, &DiffOptions::DEFAULT, &limits).unwrap();
        let forward =
            apply_hunks(old, &hunks, &ApplyOptions::STRICT, &limits).expect("forward applies");
        assert_eq!(forward.text, new);

        let options = ApplyOptions { reverse: true, ..ApplyOptions::STRICT };
        let back = apply_hunks(new, &hunks, &options, &limits).expect("reverse applies");
        assert!(back.is_clean(), "{:?}", back.applications);
        assert_eq!(back.text, old);
    }

    #[test]
    fn a_patch_applied_to_a_drifted_file_still_lands_every_hunk() {
        // The producer diffed against `old`; the target has since gained a
        // header and lost a footer. Every hunk must still find its home.
        let old: String = (0..40).map(|index| format!("line {index}\n")).collect();
        let new: String = (0..40)
            .map(|index| match index {
                5 => "FIVE\n".to_owned(),
                20 => "TWENTY\n".to_owned(),
                35 => "THIRTY FIVE\n".to_owned(),
                other => format!("line {other}\n"),
            })
            .collect();
        let limits = TextLimits::DEFAULT;
        let old_lines = split_lines(&old);
        let new_lines = split_lines(&new);
        let (ops, _) = diff_lines(&old_lines, &new_lines, &limits).unwrap();
        let hunks =
            group_hunks(&ops, &old_lines, &new_lines, &DiffOptions::DEFAULT, &limits).unwrap();
        assert_eq!(hunks.len(), 3);

        let drifted = format!("header a\nheader b\n{old}");
        let outcome = apply_hunks(&drifted, &hunks, &ApplyOptions::DEFAULT, &limits).unwrap();
        assert!(outcome.is_clean(), "{:?}", outcome.applications);
        assert_eq!(outcome.text, format!("header a\nheader b\n{new}"));
        for application in &outcome.applications {
            match application {
                HunkApplication::Applied { offset, fuzz, .. } => {
                    assert_eq!(*offset, 2);
                    assert_eq!(*fuzz, 0);
                }
                other => panic!("unexpected {other:?}"),
            }
        }
    }
}

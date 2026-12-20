//! Grouping an edit script into hunks a human can review.
//!
//! An edit script says what changed. It does not say what to *show*: a reviewer
//! reading `line 4108 was deleted` learns nothing, and a reviewer reading the
//! whole file learns nothing either. A hunk is the middle — the change plus the
//! unchanged lines around it that make the change legible.
//!
//! Two rules do all the work here, and both exist to stop a diff from being
//! technically correct and practically unreadable:
//!
//! * **Context is clamped, never wrapped.** A change three lines from the top
//!   of the file gets three leading context lines, not `context_lines` of them
//!   borrowed from nowhere.
//! * **Neighbours merge.** Two changes whose context regions touch or overlap
//!   become one hunk, because printing the same unchanged lines twice — once as
//!   the trailing context of one hunk and once as the leading context of the
//!   next — is not two reviewable units, it is one unit rendered badly.
//!
//! The merge threshold lives here and nowhere else. `2 * context_lines` is the
//! single number that decides hunk shape; re-deriving it in the serializer or
//! in patch application is how two components end up disagreeing about where a
//! hunk starts.

use serde::{Deserialize, Serialize};

use crate::diff::myers::validate_script;
use crate::diff::{DiffOp, DiffOptions};
use crate::error::{TextError, TextResult};
use crate::limits::TextLimits;
use crate::span::LineSpan;

/// How far above a hunk the section-heading search is allowed to walk.
///
/// The search is per hunk, so an unbounded walk costs O(document × hunks) just
/// to decorate a header line that no algorithm reads. A file with 20 000 hunks
/// would spend more time labelling hunks than diffing. Capping the walk makes
/// the cost linear and keeps the result deterministic: the same document always
/// yields the same heading, and a heading 40 000 lines above a change was never
/// going to describe it anyway.
const HEADING_SCAN_LINES: usize = 128;

/// Which side of the diff a hunk line belongs to.
///
/// Serialized as `context` / `deleted` / `inserted` rather than as the `' '`,
/// `'-'`, `'+'` prefix characters the text format uses. A JSON consumer that
/// switches on a single-space string is one whitespace-trimming middlebox away
/// from silently reclassifying every context line as something else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HunkLineKind {
    /// Present unchanged in both documents.
    Context,
    /// Present in the old document only.
    Deleted,
    /// Present in the new document only.
    Inserted,
}

impl HunkLineKind {
    /// The unified-format prefix character for this kind.
    ///
    /// The mapping lives on the enum so the formatter and the parser cannot
    /// drift apart: a serializer that emits `'-'` for `Inserted` produces a
    /// patch that applies cleanly and means the opposite of what it says.
    #[inline]
    pub const fn prefix(self) -> char {
        match self {
            Self::Context => ' ',
            Self::Deleted => '-',
            Self::Inserted => '+',
        }
    }

    /// The inverse of [`HunkLineKind::prefix`], for parsing.
    ///
    /// Returns `None` for every other byte, including the `'\\'` that
    /// introduces the no-newline marker: that line is metadata about the
    /// preceding line, not a line of the hunk, and counting it would shift
    /// every subsequent line number by one.
    #[inline]
    pub const fn from_prefix(prefix: char) -> Option<Self> {
        match prefix {
            ' ' => Some(Self::Context),
            '-' => Some(Self::Deleted),
            '+' => Some(Self::Inserted),
            _ => None,
        }
    }

    /// True when this line is counted against the old document's line span.
    #[inline]
    pub const fn on_old_side(self) -> bool {
        matches!(self, Self::Context | Self::Deleted)
    }

    /// True when this line is counted against the new document's line span.
    #[inline]
    pub const fn on_new_side(self) -> bool {
        matches!(self, Self::Context | Self::Inserted)
    }
}

/// One line of a hunk, without its line terminator.
///
/// The terminator is deliberately absent. A hunk is built from a document that
/// has already been split, and re-attaching `\n` here would force every
/// consumer to strip it again — including the CRLF case, where the `\r` is real
/// content that belongs to the line and the `\n` is not. Keeping the split at
/// one place is what lets a CRLF file round-trip through a patch unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HunkLine {
    pub kind: HunkLineKind,
    pub text: String,
}

impl HunkLine {
    /// Builds a line, taking anything string-like so callers do not litter
    /// `.to_owned()` at every construction site.
    pub fn new(kind: HunkLineKind, text: impl Into<String>) -> Self {
        Self { kind, text: text.into() }
    }
}

/// A contiguous window of a diff: one or more changes plus their context.
///
/// The two spans are not derivable from `lines` alone — `lines` says *what* is
/// in the window, the spans say *where* the window sits — so both are stored
/// and [`Hunk::validate`] exists to prove they still agree. Anything that
/// rebuilds a hunk (a parser, a rewriter, a test) can be wrong in exactly one
/// way, and that way is a silent off-by-one in the header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    /// 0-based half-open range of old-document lines this hunk covers.
    pub old_lines: LineSpan,
    /// 0-based half-open range of new-document lines this hunk covers.
    pub new_lines: LineSpan,
    pub lines: Vec<HunkLine>,
    /// The enclosing construct's name, as it appears after the closing `@@`.
    pub section_heading: Option<String>,
}

impl Hunk {
    /// Lines this hunk consumes from the old document: context plus deletions.
    pub fn old_count(&self) -> usize {
        self.lines.iter().filter(|line| line.kind.on_old_side()).count()
    }

    /// Lines this hunk produces in the new document: context plus insertions.
    pub fn new_count(&self) -> usize {
        self.lines.iter().filter(|line| line.kind.on_new_side()).count()
    }

    /// True when the hunk adds material and removes none.
    ///
    /// Context lines do not disqualify it. "Pure insertion" describes the
    /// *edit*, not the window: a reviewer told that a hunk only adds lines
    /// wants that to stay true when they raise `context_lines` from 0 to 3.
    /// A hunk with no changed lines at all is neither pure insertion nor pure
    /// deletion.
    pub fn is_pure_insertion(&self) -> bool {
        let mut inserted = false;
        for line in &self.lines {
            match line.kind {
                HunkLineKind::Deleted => return false,
                HunkLineKind::Inserted => inserted = true,
                HunkLineKind::Context => {}
            }
        }
        inserted
    }

    /// True when the hunk removes material and adds none. See
    /// [`Hunk::is_pure_insertion`] for why context lines are ignored.
    pub fn is_pure_deletion(&self) -> bool {
        let mut deleted = false;
        for line in &self.lines {
            match line.kind {
                HunkLineKind::Inserted => return false,
                HunkLineKind::Deleted => deleted = true,
                HunkLineKind::Context => {}
            }
        }
        deleted
    }

    /// Rejects a hunk whose declared spans disagree with its body.
    ///
    /// This is the one invariant every producer of a `Hunk` must satisfy and
    /// every consumer assumes: the header says `-12,7` and there had better be
    /// seven old-side lines. A hunk that lies about its own size applies at the
    /// wrong offset and corrupts the file instead of failing, which is the
    /// worst outcome a patch tool has.
    pub fn validate(&self) -> TextResult<()> {
        if self.old_lines.end < self.old_lines.start {
            return Err(TextError::malformed_diff(format!(
                "old span {} is inverted",
                self.old_lines
            )));
        }
        if self.new_lines.end < self.new_lines.start {
            return Err(TextError::malformed_diff(format!(
                "new span {} is inverted",
                self.new_lines
            )));
        }
        let old_count = self.old_count();
        if self.old_lines.len() != old_count {
            return Err(TextError::malformed_diff(format!(
                "old span {} covers {} lines but the body carries {old_count}",
                self.old_lines,
                self.old_lines.len()
            )));
        }
        let new_count = self.new_count();
        if self.new_lines.len() != new_count {
            return Err(TextError::malformed_diff(format!(
                "new span {} covers {} lines but the body carries {new_count}",
                self.new_lines,
                self.new_lines.len()
            )));
        }
        Ok(())
    }
}

/// Groups an edit script into reviewable hunks.
///
/// `ops` is checked against [`validate_script`] first. Grouping walks the
/// script with a running cursor, so a script whose ops are non-contiguous,
/// empty, or unmerged does not produce a bad hunk — it produces a typed
/// [`crate::TextErrorCode::MalformedDiff`] at the point the bad script entered
/// the pipeline, instead of a patch that is off by one line three stages later.
///
/// `old` and `new` must be the exact line slices the script was computed from;
/// their lengths are part of the validation. Only `options.context_lines` is
/// consulted — the comparison options shaped the script already, and applying
/// them again here would print normalized text instead of the file's real
/// content.
///
/// Fails with [`crate::TextErrorCode::LimitExceeded`] once the script would
/// produce more than [`TextLimits::max_hunks`] hunks, checked as they are
/// produced rather than after, so a pathological script cannot allocate its way
/// past the bound first.
pub fn group_hunks(
    ops: &[DiffOp],
    old: &[&str],
    new: &[&str],
    options: &DiffOptions,
    limits: &TextLimits,
) -> TextResult<Vec<Hunk>> {
    validate_script(ops, old.len(), new.len())?;

    let context = options.context_lines;
    // Two changes belong in one hunk exactly when the context they would each
    // print meets or overlaps. The first change prints `context` trailing
    // lines, the second prints `context` leading lines, so a gap of exactly
    // `2 * context` unchanged lines is fully printed either way and merging
    // costs nothing; one more line than that and merging would smuggle an
    // unrequested line into the patch. `saturating_mul` keeps an absurd
    // `context_lines` from wrapping around into "never merge".
    let max_gap = context.saturating_mul(2);

    let mut hunks: Vec<Hunk> = Vec::new();
    let mut pending: Option<Group> = None;
    let mut old_cursor = 0usize;
    let mut new_cursor = 0usize;

    for (index, op) in ops.iter().enumerate() {
        if op.is_equal() {
            old_cursor += op.old_len();
            new_cursor += op.new_len();
            continue;
        }
        match pending.as_mut() {
            Some(group) if old_cursor - group.old_end <= max_gap => {
                group.old_end = old_cursor + op.old_len();
                group.new_end = new_cursor + op.new_len();
                group.last_op = index;
            }
            _ => {
                if let Some(group) = pending.take() {
                    push_hunk(&mut hunks, &group, ops, old, new, context, limits)?;
                }
                pending = Some(Group {
                    old_start: old_cursor,
                    new_start: new_cursor,
                    old_end: old_cursor + op.old_len(),
                    new_end: new_cursor + op.new_len(),
                    first_op: index,
                    last_op: index,
                });
            }
        }
        old_cursor += op.old_len();
        new_cursor += op.new_len();
    }

    if let Some(group) = pending.take() {
        push_hunk(&mut hunks, &group, ops, old, new, context, limits)?;
    }
    Ok(hunks)
}

/// One run of changes plus every neighbour merged into it, in document
/// coordinates, together with the slice of the script that produced it.
///
/// The op indices are kept rather than re-derived from the line ranges: the
/// ranges alone cannot tell a deletion followed by an insertion from an
/// insertion followed by a deletion, and the unified format shows the two in
/// different orders.
struct Group {
    old_start: usize,
    new_start: usize,
    old_end: usize,
    new_end: usize,
    first_op: usize,
    last_op: usize,
}

fn push_hunk(
    hunks: &mut Vec<Hunk>,
    group: &Group,
    ops: &[DiffOp],
    old: &[&str],
    new: &[&str],
    context: usize,
    limits: &TextLimits,
) -> TextResult<()> {
    if hunks.len() >= limits.max_hunks {
        return Err(TextError::limit_exceeded(format!(
            "edit script groups into more than {} hunks",
            limits.max_hunks
        )));
    }

    // The equal run before a non-merged change is longer than `2 * context`
    // (otherwise the changes would have merged), and the run before the very
    // first change is the same length on both sides, so `context` lines are
    // always available on both sides at once. The extra `min` against the new
    // side carries that proof into the code: if the reasoning above is ever
    // broken by a new caller, the hunk comes out short rather than underflowing
    // into a span near `usize::MAX`.
    let leading = context.min(group.old_start).min(group.new_start);
    let trailing = context.min(old.len() - group.old_end).min(new.len() - group.new_end);

    let old_span = LineSpan::new(group.old_start - leading, group.old_end + trailing);
    let new_span = LineSpan::new(group.new_start - leading, group.new_end + trailing);

    let mut lines = Vec::with_capacity(old_span.len() + new_span.len());
    for text in old[old_span.start..group.old_start].iter().copied() {
        lines.push(HunkLine::new(HunkLineKind::Context, text));
    }
    for op in &ops[group.first_op..=group.last_op] {
        match *op {
            DiffOp::Equal { old: start, count, .. } => {
                for text in old[start..start + count].iter().copied() {
                    lines.push(HunkLine::new(HunkLineKind::Context, text));
                }
            }
            DiffOp::Delete { old: start, count } => {
                for text in old[start..start + count].iter().copied() {
                    lines.push(HunkLine::new(HunkLineKind::Deleted, text));
                }
            }
            DiffOp::Insert { new: start, count } => {
                for text in new[start..start + count].iter().copied() {
                    lines.push(HunkLine::new(HunkLineKind::Inserted, text));
                }
            }
        }
    }
    for text in old[group.old_end..old_span.end].iter().copied() {
        lines.push(HunkLine::new(HunkLineKind::Context, text));
    }

    let hunk = Hunk {
        old_lines: old_span,
        new_lines: new_span,
        lines,
        section_heading: find_section_heading(old, old_span.start),
    };
    // Self-check rather than trust: the arithmetic above is the only place in
    // the crate where a header and a body are computed independently, and a
    // mismatch here would be invisible until a patch applied at the wrong
    // offset.
    hunk.validate()?;
    hunks.push(hunk);
    Ok(())
}

/// Finds the `@@ ... @@ heading` label for a hunk starting at `hunk_start`.
///
/// The heuristic is deliberately language-agnostic: the nearest line strictly
/// above the hunk that is neither blank nor indented. In every brace, indent,
/// and keyword language a top-level declaration starts at column zero and its
/// body does not, so this finds the enclosing declaration without the crate
/// carrying a table of per-language function patterns that would rot.
///
/// The cost of that simplicity is that a closing `}` or a `#endif` at column
/// zero can win. That is accepted: a heading is an orientation aid printed in a
/// comment position, and a wrong one misleads no algorithm. Trailing whitespace
/// — including the `\r` of a CRLF document — is trimmed so the label does not
/// smuggle invisible bytes into the header line.
fn find_section_heading(old: &[&str], hunk_start: usize) -> Option<String> {
    let floor = hunk_start.saturating_sub(HEADING_SCAN_LINES);
    for index in (floor..hunk_start).rev() {
        let line = old[index];
        if line.trim().is_empty() {
            continue;
        }
        if line.starts_with(|ch: char| ch.is_whitespace()) {
            continue;
        }
        return Some(line.trim_end().to_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::myers::diff_lines;
    use crate::error::TextErrorCode;

    fn options(context: usize) -> DiffOptions {
        DiffOptions { context_lines: context, ..DiffOptions::DEFAULT }
    }

    /// The invariant every hunk in this crate must satisfy, asserted the same
    /// way in every test so a regression cannot hide behind a bespoke check.
    fn assert_hunk_invariant(hunk: &Hunk) {
        hunk.validate().expect("hunk spans must agree with its body");
        assert_eq!(hunk.old_lines.len(), hunk.old_count(), "old span vs body");
        assert_eq!(hunk.new_lines.len(), hunk.new_count(), "new span vs body");
    }

    fn group(old: &[&str], new: &[&str], context: usize) -> Vec<Hunk> {
        let (ops, _) = diff_lines(old, new, &TextLimits::DEFAULT).expect("diff");
        let hunks =
            group_hunks(&ops, old, new, &options(context), &TextLimits::DEFAULT).expect("grouping");
        for hunk in &hunks {
            assert_hunk_invariant(hunk);
        }
        hunks
    }

    fn rendered(hunk: &Hunk) -> Vec<String> {
        hunk.lines.iter().map(|line| format!("{}{}", line.kind.prefix(), line.text)).collect()
    }

    fn numbered(count: usize) -> Vec<String> {
        (0..count).map(|index| format!("l{index}")).collect()
    }

    fn borrow(lines: &[String]) -> Vec<&str> {
        lines.iter().map(String::as_str).collect()
    }

    #[test]
    fn identical_documents_produce_no_hunks() {
        let old = ["alpha", "beta", "gamma"];
        assert!(group(&old, &old, 3).is_empty());
    }

    #[test]
    fn both_documents_empty_produces_no_hunks() {
        let empty: [&str; 0] = [];
        assert!(group(&empty, &empty, 3).is_empty());
    }

    #[test]
    fn single_change_gets_context_on_both_sides() {
        let source = numbered(12);
        let mut target = source.clone();
        target[6] = "changed".to_owned();
        let hunks = group(&borrow(&source), &borrow(&target), 2);
        assert_eq!(hunks.len(), 1);
        let hunk = &hunks[0];
        assert_eq!(hunk.old_lines, LineSpan::new(4, 9));
        assert_eq!(hunk.new_lines, LineSpan::new(4, 9));
        assert_eq!(rendered(hunk), [" l4", " l5", "-l6", "+changed", " l7", " l8"]);
        assert_eq!(hunk.old_count(), 5);
        assert_eq!(hunk.new_count(), 5);
    }

    #[test]
    fn context_is_clamped_at_both_document_edges() {
        let source = numbered(4);
        let mut target = source.clone();
        target[0] = "first".to_owned();
        target[3] = "last".to_owned();
        let hunks = group(&borrow(&source), &borrow(&target), 5);
        assert_eq!(hunks.len(), 1, "clamped context still merges the two ends");
        assert_eq!(hunks[0].old_lines, LineSpan::new(0, 4));
        assert_eq!(hunks[0].new_lines, LineSpan::new(0, 4));
    }

    #[test]
    fn changes_separated_by_exactly_twice_the_context_merge() {
        // context 2 -> gap threshold 4. Changing l3 and l8 leaves l4..l7.
        let source = numbered(14);
        let mut target = source.clone();
        target[3] = "x".to_owned();
        target[8] = "y".to_owned();
        let hunks = group(&borrow(&source), &borrow(&target), 2);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].old_lines, LineSpan::new(1, 11));
    }

    #[test]
    fn changes_separated_by_one_more_than_twice_the_context_stay_apart() {
        // Same setup, one extra unchanged line between the changes.
        let source = numbered(14);
        let mut target = source.clone();
        target[3] = "x".to_owned();
        target[9] = "y".to_owned();
        let hunks = group(&borrow(&source), &borrow(&target), 2);
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].old_lines, LineSpan::new(1, 6));
        assert_eq!(hunks[1].old_lines, LineSpan::new(7, 12));
    }

    #[test]
    fn zero_context_keeps_a_replacement_in_one_hunk() {
        let source = ["a", "b", "c"];
        let target = ["a", "B", "c"];
        let hunks = group(&source, &target, 0);
        assert_eq!(hunks.len(), 1);
        assert_eq!(rendered(&hunks[0]), ["-b", "+B"]);
        assert_eq!(hunks[0].old_lines, LineSpan::new(1, 2));
        assert_eq!(hunks[0].new_lines, LineSpan::new(1, 2));
    }

    #[test]
    fn zero_context_splits_changes_one_line_apart() {
        let source = ["a", "b", "c", "d"];
        let target = ["A", "b", "C", "d"];
        let hunks = group(&source, &target, 0);
        assert_eq!(hunks.len(), 2);
        assert_eq!(rendered(&hunks[0]), ["-a", "+A"]);
        assert_eq!(rendered(&hunks[1]), ["-c", "+C"]);
    }

    #[test]
    fn insertion_into_an_empty_document() {
        let source: [&str; 0] = [];
        let target = ["one", "two"];
        let hunks = group(&source, &target, 3);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].old_lines, LineSpan::new(0, 0));
        assert_eq!(hunks[0].new_lines, LineSpan::new(0, 2));
        assert!(hunks[0].is_pure_insertion());
        assert!(!hunks[0].is_pure_deletion());
        assert_eq!(hunks[0].section_heading, None);
        assert_eq!(hunks[0].old_count(), 0);
    }

    #[test]
    fn deletion_down_to_an_empty_document() {
        let source = ["one", "two"];
        let target: [&str; 0] = [];
        let hunks = group(&source, &target, 3);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].old_lines, LineSpan::new(0, 2));
        assert_eq!(hunks[0].new_lines, LineSpan::new(0, 0));
        assert!(hunks[0].is_pure_deletion());
        assert!(!hunks[0].is_pure_insertion());
    }

    #[test]
    fn a_replacement_is_neither_pure_insertion_nor_pure_deletion() {
        let hunks = group(&["a"], &["b"], 0);
        assert!(!hunks[0].is_pure_insertion());
        assert!(!hunks[0].is_pure_deletion());
    }

    #[test]
    fn a_context_only_hunk_is_neither_pure_kind() {
        let hunk = Hunk {
            old_lines: LineSpan::new(0, 1),
            new_lines: LineSpan::new(0, 1),
            lines: vec![HunkLine::new(HunkLineKind::Context, "same")],
            section_heading: None,
        };
        assert_hunk_invariant(&hunk);
        assert!(!hunk.is_pure_insertion());
        assert!(!hunk.is_pure_deletion());
    }

    #[test]
    fn pure_insertion_survives_surrounding_context() {
        let source = ["a", "b", "c"];
        let target = ["a", "b", "new", "c"];
        let hunks = group(&source, &target, 3);
        assert_eq!(hunks.len(), 1);
        assert!(hunks[0].is_pure_insertion());
        assert_eq!(rendered(&hunks[0]), [" a", " b", "+new", " c"]);
    }

    #[test]
    fn unicode_lines_survive_grouping_byte_exactly() {
        // Multi-byte CJK, an emoji with a variation selector, and a combining
        // acute accent that is a separate scalar from the letter it marks.
        let source = ["日本語", "e\u{0301}clair", "🌍", "tail"];
        let target = ["日本語", "e\u{0301}clair!", "🌍\u{FE0F}", "tail"];
        let hunks = group(&source, &target, 1);
        assert_eq!(hunks.len(), 1);
        let body = rendered(&hunks[0]);
        assert_eq!(body[0], " 日本語");
        assert!(body.contains(&"-e\u{0301}clair".to_owned()));
        assert!(body.contains(&"+e\u{0301}clair!".to_owned()));
        assert!(body.contains(&"+🌍\u{FE0F}".to_owned()));
    }

    #[test]
    fn a_combining_mark_alone_is_a_real_change() {
        let source = ["cafe"];
        let target = ["cafe\u{0301}"];
        let hunks = group(&source, &target, 0);
        assert_eq!(rendered(&hunks[0]), ["-cafe", "+cafe\u{0301}"]);
    }

    #[test]
    fn crlf_carriage_returns_stay_inside_the_line_text() {
        let source = ["alpha\r", "beta\r", "gamma\r"];
        let target = ["alpha\r", "BETA\r", "gamma\r"];
        let hunks = group(&source, &target, 1);
        assert_eq!(hunks.len(), 1);
        assert_eq!(rendered(&hunks[0]), [" alpha\r", "-beta\r", "+BETA\r", " gamma\r"]);
    }

    #[test]
    fn a_line_that_differs_only_by_a_carriage_return_is_a_change() {
        let hunks = group(&["x"], &["x\r"], 0);
        assert_eq!(rendered(&hunks[0]), ["-x", "+x\r"]);
    }

    #[test]
    fn section_heading_uses_the_nearest_unindented_line() {
        let source = ["fn outer() {", "    let a = 1;", "    let b = 2;", "}"];
        let target = ["fn outer() {", "    let a = 1;", "    let b = 3;", "}"];
        let hunks = group(&source, &target, 1);
        assert_eq!(hunks[0].section_heading.as_deref(), Some("fn outer() {"));
    }

    #[test]
    fn section_heading_skips_blank_and_indented_lines() {
        let source = ["mod thing {", "", "    ", "    let a = 1;"];
        let target = ["mod thing {", "", "    ", "    let a = 2;"];
        let hunks = group(&source, &target, 0);
        assert_eq!(hunks[0].section_heading.as_deref(), Some("mod thing {"));
    }

    #[test]
    fn section_heading_trims_a_trailing_carriage_return() {
        let source = ["fn f() {\r", "    a\r"];
        let target = ["fn f() {\r", "    b\r"];
        let hunks = group(&source, &target, 0);
        assert_eq!(hunks[0].section_heading.as_deref(), Some("fn f() {"));
    }

    #[test]
    fn section_heading_is_none_when_the_hunk_starts_at_line_zero() {
        let hunks = group(&["a", "b"], &["A", "b"], 3);
        assert_eq!(hunks[0].section_heading, None);
    }

    #[test]
    fn section_heading_is_none_when_everything_above_is_indented() {
        let source = vec!["    a".to_owned(), "    b".to_owned(), "    c".to_owned()];
        let mut target = source.clone();
        target[2] = "    C".to_owned();
        let hunks = group(&borrow(&source), &borrow(&target), 0);
        assert_eq!(hunks[0].section_heading, None);
    }

    #[test]
    fn section_heading_scan_stops_after_the_bound() {
        let mut source: Vec<String> = vec!["fn top() {".to_owned()];
        for index in 0..HEADING_SCAN_LINES + 10 {
            source.push(format!("    step {index};"));
        }
        let mut target = source.clone();
        let last = target.len() - 1;
        target[last] = "    changed;".to_owned();
        let hunks = group(&borrow(&source), &borrow(&target), 0);
        assert_eq!(hunks.len(), 1);
        assert_eq!(
            hunks[0].section_heading, None,
            "the heading sits further above the hunk than the scan bound"
        );

        // The same shape inside the bound does find it.
        let mut near: Vec<String> = vec!["fn top() {".to_owned()];
        for index in 0..10 {
            near.push(format!("    step {index};"));
        }
        let mut near_target = near.clone();
        let last = near_target.len() - 1;
        near_target[last] = "    changed;".to_owned();
        let hunks = group(&borrow(&near), &borrow(&near_target), 0);
        assert_eq!(hunks[0].section_heading.as_deref(), Some("fn top() {"));
    }

    #[test]
    fn three_separate_changes_stay_three_hunks() {
        let source = numbered(40);
        let mut target = source.clone();
        target[2] = "a".to_owned();
        target[20] = "b".to_owned();
        target[35] = "c".to_owned();
        let hunks = group(&borrow(&source), &borrow(&target), 3);
        assert_eq!(hunks.len(), 3);
        assert_eq!(hunks[0].old_lines, LineSpan::new(0, 6));
        assert_eq!(hunks[1].old_lines, LineSpan::new(17, 24));
        assert_eq!(hunks[2].old_lines, LineSpan::new(32, 39));
    }

    #[test]
    fn max_hunks_is_enforced() {
        // TINY allows 8 hunks; build 9 changes spaced far enough not to merge.
        let source = numbered(200);
        let mut target = source.clone();
        for index in 0..9 {
            target[index * 20] = format!("changed {index}");
        }
        let old = borrow(&source);
        let new = borrow(&target);
        let (ops, _) = diff_lines(&old, &new, &TextLimits::DEFAULT).expect("diff");
        let error = group_hunks(&ops, &old, &new, &options(3), &TextLimits::TINY)
            .expect_err("nine hunks exceeds TINY.max_hunks");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);

        // Eight fit exactly.
        let mut eight = source.clone();
        for index in 0..8 {
            eight[index * 20] = format!("changed {index}");
        }
        let eight_new = borrow(&eight);
        let (ops, _) = diff_lines(&old, &eight_new, &TextLimits::DEFAULT).expect("diff");
        let hunks = group_hunks(&ops, &old, &eight_new, &options(3), &TextLimits::TINY)
            .expect("eight hunks fit");
        assert_eq!(hunks.len(), 8);
    }

    #[test]
    fn a_script_that_does_not_cover_the_documents_is_rejected() {
        let old = ["a", "b"];
        let new = ["a", "b"];
        let ops = [DiffOp::Equal { old: 0, new: 0, count: 1 }];
        let error = group_hunks(&ops, &old, &new, &options(3), &TextLimits::DEFAULT)
            .expect_err("script covers one line of a two-line document");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
    }

    #[test]
    fn a_non_contiguous_script_is_rejected() {
        let old = ["a", "b", "c"];
        let new = ["a", "b", "c"];
        let ops = [
            DiffOp::Equal { old: 0, new: 0, count: 1 },
            DiffOp::Equal { old: 2, new: 2, count: 2 },
        ];
        let error = group_hunks(&ops, &old, &new, &options(3), &TextLimits::DEFAULT)
            .expect_err("second op starts at the wrong cursor");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
    }

    #[test]
    fn validate_rejects_a_span_that_disagrees_with_the_body() {
        let hunk = Hunk {
            old_lines: LineSpan::new(0, 5),
            new_lines: LineSpan::new(0, 1),
            lines: vec![HunkLine::new(HunkLineKind::Context, "only one")],
            section_heading: None,
        };
        let error = hunk.validate().expect_err("span claims five lines");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert!(error.detail.contains("old span"), "{}", error.detail);
    }

    #[test]
    fn validate_rejects_an_inverted_span() {
        let hunk = Hunk {
            old_lines: LineSpan::new(9, 2),
            new_lines: LineSpan::new(0, 0),
            lines: Vec::new(),
            section_heading: None,
        };
        let error = hunk.validate().expect_err("inverted span");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert!(error.detail.contains("inverted"), "{}", error.detail);
    }

    #[test]
    fn deletion_precedes_insertion_inside_a_replacement() {
        let source = ["keep", "old one", "old two", "keep2"];
        let target = ["keep", "new one", "keep2"];
        let hunks = group(&source, &target, 1);
        assert_eq!(hunks.len(), 1);
        let body = rendered(&hunks[0]);
        let first_minus = body.iter().position(|line| line.starts_with('-')).unwrap();
        let first_plus = body.iter().position(|line| line.starts_with('+')).unwrap();
        assert!(first_minus < first_plus, "{body:?}");
    }

    #[test]
    fn adversarial_alternating_changes_collapse_into_one_hunk() {
        // Every other line changes. With context 3 the gaps are all 1, far
        // below the threshold, so the whole file must become a single hunk
        // rather than 50 hunks that each reprint their neighbours.
        let source = numbered(100);
        let mut target = source.clone();
        for index in (0..100).step_by(2) {
            target[index] = format!("x{index}");
        }
        let hunks = group(&borrow(&source), &borrow(&target), 3);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].old_lines, LineSpan::new(0, 100));
        assert_eq!(hunks[0].old_count(), 100);
        assert_eq!(hunks[0].new_count(), 100);
    }

    #[test]
    fn adversarial_empty_and_whitespace_lines_are_content() {
        let source = ["", " ", "", "\t", ""];
        let target = ["", " ", "x", "\t", ""];
        let hunks = group(&source, &target, 1);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].old_lines, LineSpan::new(1, 4));
        assert_eq!(rendered(&hunks[0]), ["  ", "-", "+x", " \t"]);
        assert_eq!(hunks[0].section_heading, None, "a blank line is not a heading");
    }

    #[test]
    fn huge_context_request_does_not_overflow() {
        let hunks = group(&["a", "b"], &["A", "b"], usize::MAX);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].old_lines, LineSpan::new(0, 2));
    }

    #[test]
    fn line_kind_prefixes_round_trip() {
        for kind in [HunkLineKind::Context, HunkLineKind::Deleted, HunkLineKind::Inserted] {
            assert_eq!(HunkLineKind::from_prefix(kind.prefix()), Some(kind));
        }
        assert_eq!(HunkLineKind::from_prefix('\\'), None);
        assert_eq!(HunkLineKind::from_prefix('@'), None);
        assert!(HunkLineKind::Context.on_old_side() && HunkLineKind::Context.on_new_side());
        assert!(HunkLineKind::Deleted.on_old_side() && !HunkLineKind::Deleted.on_new_side());
        assert!(!HunkLineKind::Inserted.on_old_side() && HunkLineKind::Inserted.on_new_side());
    }

    #[test]
    fn hunk_serializes_with_camel_case_fields_and_snake_case_kinds() {
        let hunk = Hunk {
            old_lines: LineSpan::new(3, 5),
            new_lines: LineSpan::new(3, 4),
            lines: vec![
                HunkLine::new(HunkLineKind::Context, "keep"),
                HunkLine::new(HunkLineKind::Deleted, "gone"),
            ],
            section_heading: Some("fn f()".to_owned()),
        };
        let json = serde_json::to_string(&hunk).expect("serialize");
        assert!(json.contains("\"oldLines\""), "{json}");
        assert!(json.contains("\"newLines\""), "{json}");
        assert!(json.contains("\"sectionHeading\""), "{json}");
        assert!(json.contains("\"context\""), "{json}");
        assert!(json.contains("\"deleted\""), "{json}");
        let back: Hunk = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, hunk);
    }
}

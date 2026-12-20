//! Byte offsets on one side, line coordinates on the other, and a table between
//! them that is built exactly once.
//!
//! A mutation plan routinely addresses hundreds of spans in one document. If
//! each conversion rescanned the text for newlines the plan would cost
//! `O(spans * bytes)`; with [`LineIndex`] it costs one scan plus a binary search
//! per conversion. That is the whole reason this type exists, and it is why the
//! index is passed around rather than reconstructed at each call site.
//!
//! ## What counts as a line
//!
//! The index is built over LF-normalized text — [`crate::encoding`] has already
//! run — so `\n` is the only terminator recognized here. A lone `\r` in the
//! middle of a document is ordinary content, not a break: treating it as one
//! would silently disagree with the normalizer that produced the text, and two
//! components disagreeing about where line 40 starts is how a patch lands in
//! the wrong place.
//!
//! A trailing newline terminates the last line, it does not begin a new empty
//! one. `"a\nb\n"` has two lines. `"a\nb"` also has two. `"\n"` has one, and it
//! is empty. `""` has none. The phantom-trailing-line convention is the other
//! defensible choice, and rejecting it here means `split_lines` and
//! `join_lines` round-trip without a special case.

use crate::error::{TextError, TextErrorCode, TextResult};
use crate::limits::TextLimits;
use crate::span::{ByteSpan, LineSpan, Position};

/// A precomputed map from byte offsets to line coordinates for one immutable
/// snapshot of a document.
///
/// The index stores the byte offset at which each line begins, plus the two
/// facts that cannot be recovered from that table alone: the document's total
/// length and whether it ends with a terminator. Those two are what let
/// [`LineIndex::line_end`] answer for the last line without looking at the text
/// again.
///
/// The index borrows nothing. It is valid only for the exact bytes it was built
/// from, so the methods that need the text back ([`LineIndex::position_at`],
/// [`LineIndex::offset_at`]) verify the length they are handed and refuse with
/// [`TextErrorCode::StaleBaseline`] on a mismatch rather than reporting a
/// coordinate computed against a document that no longer exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineIndex {
    /// Byte offset of the first byte of each line, ascending, no duplicates.
    /// Empty exactly when the document is empty.
    line_starts: Vec<usize>,
    byte_len: usize,
    ends_with_newline: bool,
}

impl LineIndex {
    /// Scans `text` once, refusing documents outside `limits` before the scan
    /// can allocate a table proportional to a hostile input.
    ///
    /// The line count and the per-line byte length are checked *during* the
    /// scan, not after it: a 4-million-line refusal that first materializes a
    /// 4-million-entry `Vec` has already paid the cost the limit exists to
    /// avoid. Fails with [`TextErrorCode::LimitExceeded`] on
    /// `max_document_bytes`, `max_lines`, or `max_line_bytes`.
    pub fn build(text: &str, limits: &TextLimits) -> TextResult<Self> {
        Self::scan(text, Some(limits))
    }

    /// Builds the index with no limit enforcement, for text the caller already
    /// admitted through a limit check.
    ///
    /// Re-checking a document the encoding layer just measured costs a second
    /// pass and buys nothing, so internal pipelines use this. It is infallible
    /// by construction: the only refusals [`LineIndex::build`] can produce come
    /// from the limits, and there are none here.
    pub fn build_unchecked(text: &str) -> Self {
        Self::scan(text, None).expect("a scan with no limits has no refusal path")
    }

    fn scan(text: &str, limits: Option<&TextLimits>) -> TextResult<Self> {
        if let Some(limits) = limits {
            limits.check_document(text.len())?;
        }

        let bytes = text.as_bytes();
        let mut line_starts: Vec<usize> = Vec::new();
        if !bytes.is_empty() {
            line_starts.push(0);
        }

        let mut line_open_at = 0usize;
        for (offset, &byte) in bytes.iter().enumerate() {
            if byte != b'\n' {
                continue;
            }
            if let Some(limits) = limits {
                limits.check_line_bytes(offset - line_open_at, line_starts.len() - 1)?;
            }
            // A terminator at the very last byte closes the final line; it does
            // not open a new one.
            if offset + 1 < bytes.len() {
                line_starts.push(offset + 1);
                if let Some(limits) = limits {
                    limits.check_lines(line_starts.len())?;
                }
            }
            line_open_at = offset + 1;
        }

        // The tail after the last terminator, when the document does not end
        // with one, is a line whose length nothing has checked yet.
        if let Some(limits) = limits {
            if line_open_at < bytes.len() {
                limits.check_line_bytes(bytes.len() - line_open_at, line_starts.len() - 1)?;
            }
        }

        Ok(Self {
            line_starts,
            byte_len: bytes.len(),
            ends_with_newline: bytes.last() == Some(&b'\n'),
        })
    }

    /// Number of lines, where a trailing terminator closes a line instead of
    /// opening an empty one. Zero for an empty document.
    #[inline]
    pub fn line_count(&self) -> usize {
        self.line_starts.len()
    }

    /// Length in bytes of the document the index was built from. Callers use it
    /// to detect that they are holding the wrong snapshot.
    #[inline]
    pub fn byte_len(&self) -> usize {
        self.byte_len
    }

    /// Whether the final byte is a terminator.
    ///
    /// Patch emitters need this to decide whether to write the
    /// `\ No newline at end of file` marker, and joiners need it to reproduce
    /// the document byte-for-byte.
    #[inline]
    pub fn ends_with_newline(&self) -> bool {
        self.ends_with_newline
    }

    /// First byte offset of the 0-based `line`.
    ///
    /// `line == line_count()` is [`TextErrorCode::OutOfRange`], not the end of
    /// the document: an append point is expressed as an empty
    /// [`LineIndex::span_of_lines`], which keeps "where a line starts" from
    /// quietly answering for a line that does not exist.
    pub fn line_start(&self, line: usize) -> TextResult<usize> {
        self.line_starts.get(line).copied().ok_or_else(|| self.no_such_line(line))
    }

    /// Byte offset one past the last content byte of `line`, excluding the
    /// terminator.
    ///
    /// Excluding it is what makes `line_start(l)..line_end(l)` the text a human
    /// sees on that line; the terminator belongs to the gap between lines, and
    /// [`LineIndex::span_of_lines`] is the accessor that deliberately swallows
    /// it.
    pub fn line_end(&self, line: usize) -> TextResult<usize> {
        let count = self.line_count();
        if line >= count {
            return Err(self.no_such_line(line));
        }
        if line + 1 < count {
            // The next line begins one byte after this line's `\n`.
            Ok(self.line_starts[line + 1] - 1)
        } else if self.ends_with_newline {
            Ok(self.byte_len - 1)
        } else {
            Ok(self.byte_len)
        }
    }

    /// The content of `line` as a byte span, terminator excluded.
    pub fn line_span(&self, line: usize) -> TextResult<ByteSpan> {
        Ok(ByteSpan::new(self.line_start(line)?, self.line_end(line)?))
    }

    /// The byte span covering a half-open range of lines, **including** the
    /// terminator of the last line in the range.
    ///
    /// This is the asymmetry that matters. Cutting `[start_of_line_a,
    /// end_of_line_b)` without the terminator and splicing in replacement text
    /// welds the replacement onto the following line. Including it means a
    /// caller can replace lines 3..5 with `"x\ny\n"` and get a document that
    /// still has the same shape. When the range reaches the end of the document
    /// the span reaches `byte_len()`, so deleting the last line also removes the
    /// newline that would otherwise be left dangling.
    ///
    /// `lines.start == lines.end` yields an empty span at that line's start,
    /// which is the insertion point *before* that line. `lines.start ==
    /// lines.end == line_count()` yields an empty span at the end of the
    /// document — the append point. A reversed range or an end past
    /// `line_count()` is [`TextErrorCode::OutOfRange`].
    pub fn span_of_lines(&self, lines: LineSpan) -> TextResult<ByteSpan> {
        let count = self.line_count();
        if lines.start > lines.end {
            return Err(TextError::out_of_range(format!("line range {lines} is reversed")));
        }
        if lines.end > count {
            return Err(TextError::out_of_range(format!(
                "line range {lines} ends past line count {count}"
            ))
            .at_line(lines.end.saturating_add(1)));
        }
        let bound = |line: usize| -> usize {
            if line < count {
                self.line_starts[line]
            } else {
                self.byte_len
            }
        };
        Ok(ByteSpan::new(bound(lines.start), bound(lines.end)))
    }

    /// The 0-based index of the line containing `offset`.
    ///
    /// `offset == byte_len()` is accepted and answers with the last line, so a
    /// caller walking a span to its exclusive end never has to special-case the
    /// final position. An empty document answers `0` for offset `0`, because a
    /// cursor in an empty buffer is on the first line even though no line has
    /// been written yet.
    ///
    /// This is pure arithmetic over the offset table; it does not consult the
    /// text and therefore cannot report [`TextErrorCode::NotCharBoundary`]. Use
    /// [`LineIndex::position_at`] when the offset came from outside and needs
    /// validating.
    pub fn line_at(&self, offset: usize) -> TextResult<usize> {
        if offset > self.byte_len {
            return Err(TextError::out_of_range(format!(
                "offset {offset} is past document length {}",
                self.byte_len
            ))
            .at_offset(offset));
        }
        if self.line_starts.is_empty() {
            return Ok(0);
        }
        // `partition_point` is the binary search: the count of line starts at
        // or before `offset`, which is one more than that line's index.
        Ok(self.line_starts.partition_point(|&start| start <= offset) - 1)
    }

    /// The human coordinate for `offset`: 1-based line, 1-based column counting
    /// **Unicode scalar values**.
    ///
    /// Not bytes, and not grapheme clusters. A combining mark is its own column
    /// and a ZWJ emoji family is seven. Editors disagree on this — LSP counts
    /// UTF-16 code units, some terminals count display cells — so the choice is
    /// stated here and pinned by tests instead of being inferred from whichever
    /// call site last got lucky.
    ///
    /// An offset sitting past a line's last content byte (only reachable at the
    /// very end of a document that ends with a terminator) reports that line's
    /// end column rather than counting the newline as a character, because a
    /// newline occupies no column a reader can point at.
    ///
    /// Refuses with [`TextErrorCode::StaleBaseline`] when `text` is not the
    /// document the index was built from, [`TextErrorCode::NotCharBoundary`]
    /// when the offset splits a character, and
    /// [`TextErrorCode::OutOfRange`] past the end.
    pub fn position_at(&self, text: &str, offset: usize) -> TextResult<Position> {
        self.check_baseline(text)?;
        if offset > self.byte_len {
            return Err(TextError::out_of_range(format!(
                "offset {offset} is past document length {}",
                self.byte_len
            ))
            .at_offset(offset));
        }
        if !text.is_char_boundary(offset) {
            return Err(TextError::new(
                TextErrorCode::NotCharBoundary,
                format!("offset {offset} splits a UTF-8 character"),
            )
            .at_offset(offset));
        }
        if self.line_starts.is_empty() {
            return Ok(Position::START);
        }
        let line = self.line_at(offset)?;
        let start = self.line_starts[line];
        let capped = offset.min(self.line_end(line)?);
        let column = text[start..capped].chars().count() + 1;
        Ok(Position::new(line + 1, column, offset))
    }

    /// The byte offset of a **1-based** `line` and **1-based** `column`,
    /// counting Unicode scalar values — the exact inverse of
    /// [`LineIndex::position_at`]'s coordinate system.
    ///
    /// One-based here rather than the 0-based indices the rest of this type
    /// takes, because this function's whole job is to consume the coordinate a
    /// human or a [`Position`] produced. Mixing the two conventions in one call
    /// is an off-by-one waiting to happen, so the doc says it and the tests
    /// round-trip it.
    ///
    /// A `column` past the end of the line **clamps to the line's end**
    /// (terminator excluded) instead of failing: callers are usually reporting
    /// a coordinate that came from an editor with a different column
    /// definition, and clamping keeps them addressing the right line. A `line`
    /// past the end does *not* clamp — that is
    /// [`TextErrorCode::OutOfRange`], because silently retargeting a whole line
    /// is a real edit landing in the wrong place. `line == 0` or `column == 0`
    /// is likewise out of range: those coordinates do not exist in a 1-based
    /// system, and accepting them would hide a caller that forgot to convert.
    ///
    /// The returned offset always lands on a UTF-8 character boundary, so it
    /// can be fed straight into a [`ByteSpan`] without a second validation.
    pub fn offset_at(&self, text: &str, line: usize, column: usize) -> TextResult<usize> {
        self.check_baseline(text)?;
        if line == 0 {
            return Err(TextError::out_of_range("line numbers are 1-based, got 0"));
        }
        if column == 0 {
            return Err(TextError::out_of_range("column numbers are 1-based, got 0"));
        }
        if self.line_starts.is_empty() {
            // An empty document still has the coordinate 1:1, which is what
            // `position_at` reports for offset 0; the inverse must accept it.
            if line == 1 {
                return Ok(0);
            }
            return Err(
                TextError::out_of_range(format!("line {line} in an empty document")).at_line(line)
            );
        }
        if line > self.line_starts.len() {
            return Err(TextError::out_of_range(format!(
                "line {line} is past line count {}",
                self.line_starts.len()
            ))
            .at_line(line));
        }
        let index = line - 1;
        let start = self.line_starts[index];
        let end = self.line_end(index)?;
        // Walking at most one line's characters keeps this bounded by
        // `max_line_bytes`, which `build` already enforced.
        let offset = text[start..end]
            .char_indices()
            .nth(column - 1)
            .map_or(end, |(within, _)| start + within);
        Ok(offset)
    }

    /// The half-open range of lines a byte span touches, which is what turns a
    /// byte edit into a reviewable line-oriented hunk.
    ///
    /// The result always satisfies `span_of_lines(lines_of_span(s))` contains
    /// `s`: the range is widened to whole lines, never narrowed. An **empty**
    /// span still yields the single line it sits inside rather than an empty
    /// line range, because an insertion point has to be attributed to a line
    /// before it can be shown in a diff. Only an empty document yields an empty
    /// line range.
    ///
    /// A reversed span or one reaching past the document is
    /// [`TextErrorCode::OutOfRange`]. Character boundaries are not checked
    /// here — the index does not hold the text — so a span from an untrusted
    /// source should be validated by the mutation kernel before it is applied.
    pub fn lines_of_span(&self, span: ByteSpan) -> TextResult<LineSpan> {
        if span.start > span.end {
            return Err(TextError::out_of_range(format!("byte span {span} is reversed")));
        }
        if span.end > self.byte_len {
            return Err(TextError::out_of_range(format!(
                "byte span {span} ends past document length {}",
                self.byte_len
            ))
            .at_offset(span.end));
        }
        if self.line_starts.is_empty() {
            return Ok(LineSpan::new(0, 0));
        }
        let first = self.line_at(span.start)?;
        // For a non-empty span the last touched byte is `end - 1`; an offset
        // equal to a line start would otherwise pull in the following line.
        let last = if span.is_empty() { first } else { self.line_at(span.end - 1)? };
        Ok(LineSpan::new(first, last + 1))
    }

    fn check_baseline(&self, text: &str) -> TextResult<()> {
        if text.len() != self.byte_len {
            return Err(TextError::new(
                TextErrorCode::StaleBaseline,
                format!(
                    "index was built over {} bytes but was given {}",
                    self.byte_len,
                    text.len()
                ),
            ));
        }
        Ok(())
    }

    fn no_such_line(&self, line: usize) -> TextError {
        TextError::out_of_range(format!(
            "line {line} is past line count {}",
            self.line_starts.len()
        ))
        // Saturating: the reported 1-based line is decoration, and a caller
        // passing `usize::MAX` must get a refusal, not an overflow panic.
        .at_line(line.saturating_add(1))
    }
}

/// Splits LF-normalized text into line contents, terminators excluded.
///
/// Agrees with [`LineIndex`] on every edge: `""` yields no lines, `"\n"` yields
/// one empty line, and a trailing terminator does not append a phantom empty
/// line. A differ that used `str::lines` instead would silently swallow a lone
/// `\r` as a terminator and disagree with the index about line numbering.
///
/// The slices borrow `text`, so splitting a document costs one allocation for
/// the vector and none for its contents.
pub fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let body = text.strip_suffix('\n').unwrap_or(text);
    body.split('\n').collect()
}

/// Rejoins line contents with LF terminators, appending a final terminator when
/// `trailing_newline` is set.
///
/// The exact inverse of [`split_lines`]:
/// `join_lines(&split_lines(t), t.ends_with('\n')) == t` for every `t`. That
/// identity is why `trailing_newline` is a parameter rather than an inferred
/// default — whether a file ends with a newline is a property of the original
/// that a round trip must preserve, not a style choice this function gets to
/// make. An empty slice yields an empty string regardless, since there is no
/// line for a terminator to belong to.
pub fn join_lines(lines: &[&str], trailing_newline: bool) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let content: usize = lines.iter().map(|line| line.len()).sum();
    let mut out = String::with_capacity(content + lines.len());
    for (index, line) in lines.iter().enumerate() {
        if index > 0 {
            out.push('\n');
        }
        out.push_str(line);
    }
    if trailing_newline {
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const COMBINING: &str = "e\u{0301}"; // "e" + COMBINING ACUTE ACCENT, 3 bytes, 2 scalars
    const FAMILY: &str = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}"; // 25 bytes, 7 scalars

    fn index(text: &str) -> LineIndex {
        LineIndex::build(text, &TextLimits::DEFAULT).expect("default limits admit fixtures")
    }

    fn code(err: &TextError) -> TextErrorCode {
        err.code
    }

    /// Independent of the binary search: which line owns `offset`, by walking.
    fn naive_line_at(text: &str, offset: usize) -> usize {
        if text.is_empty() {
            return 0;
        }
        let mut line = 0usize;
        for &byte in &text.as_bytes()[..offset] {
            if byte == b'\n' {
                line += 1;
            }
        }
        // A terminator at the very end does not open a line to land on.
        let max = split_lines(text).len() - 1;
        line.min(max)
    }

    // ---- shape of the index -------------------------------------------------

    #[test]
    fn empty_document_has_no_lines() {
        let idx = index("");
        assert_eq!(idx.line_count(), 0);
        assert_eq!(idx.byte_len(), 0);
        assert!(!idx.ends_with_newline());
        assert_eq!(idx.line_at(0).unwrap(), 0);
        assert_eq!(idx.span_of_lines(LineSpan::new(0, 0)).unwrap(), ByteSpan::EMPTY);
        assert_eq!(idx.lines_of_span(ByteSpan::EMPTY).unwrap(), LineSpan::new(0, 0));
    }

    #[test]
    fn single_line_without_terminator() {
        let idx = index("a");
        assert_eq!(idx.line_count(), 1);
        assert_eq!(idx.byte_len(), 1);
        assert!(!idx.ends_with_newline());
        assert_eq!(idx.line_span(0).unwrap(), ByteSpan::new(0, 1));
    }

    #[test]
    fn lone_newline_is_one_empty_line() {
        let idx = index("\n");
        assert_eq!(idx.line_count(), 1);
        assert!(idx.ends_with_newline());
        assert_eq!(idx.line_span(0).unwrap(), ByteSpan::new(0, 0));
        assert_eq!(split_lines("\n"), vec![""]);
    }

    #[test]
    fn trailing_terminator_does_not_create_a_phantom_line() {
        let idx = index("a\nb\n");
        assert_eq!(idx.line_count(), 2);
        assert!(idx.ends_with_newline());
        assert_eq!(idx.line_span(0).unwrap(), ByteSpan::new(0, 1));
        assert_eq!(idx.line_span(1).unwrap(), ByteSpan::new(2, 3));
        assert!(idx.line_span(2).is_err());
    }

    #[test]
    fn missing_trailing_terminator_still_counts_the_last_line() {
        let idx = index("a\nb");
        assert_eq!(idx.line_count(), 2);
        assert!(!idx.ends_with_newline());
        assert_eq!(idx.line_span(1).unwrap(), ByteSpan::new(2, 3));
    }

    #[test]
    fn consecutive_terminators_make_empty_lines() {
        let text = "a\n\n\nb\n";
        let idx = index(text);
        assert_eq!(idx.line_count(), 4);
        assert_eq!(idx.line_span(0).unwrap().slice(text), Some("a"));
        assert_eq!(idx.line_span(1).unwrap().slice(text), Some(""));
        assert_eq!(idx.line_span(2).unwrap().slice(text), Some(""));
        assert_eq!(idx.line_span(3).unwrap().slice(text), Some("b"));
    }

    #[test]
    fn document_of_only_terminators() {
        let text = "\n\n\n\n";
        let idx = index(text);
        assert_eq!(idx.line_count(), 4);
        for line in 0..4 {
            assert!(idx.line_span(line).unwrap().is_empty());
        }
        assert_eq!(split_lines(text), vec!["", "", "", ""]);
        assert_eq!(join_lines(&split_lines(text), true), text);
    }

    // ---- CR handling --------------------------------------------------------

    #[test]
    fn lone_cr_is_not_a_terminator() {
        let text = "a\rb\nc";
        let idx = index(text);
        assert_eq!(idx.line_count(), 2);
        assert_eq!(idx.line_span(0).unwrap().slice(text), Some("a\rb"));
        assert_eq!(idx.line_span(1).unwrap().slice(text), Some("c"));
    }

    #[test]
    fn crlf_leaves_the_cr_in_the_line_content() {
        // Un-normalized text is not this module's job to fix, but it must not
        // be silently mis-indexed either: the CR is content, the LF is the
        // break.
        let text = "a\r\nb\r\n";
        let idx = index(text);
        assert_eq!(idx.line_count(), 2);
        assert_eq!(idx.line_span(0).unwrap().slice(text), Some("a\r"));
        assert_eq!(idx.line_span(1).unwrap().slice(text), Some("b\r"));
        assert_eq!(split_lines(text), vec!["a\r", "b\r"]);
    }

    #[test]
    fn cr_at_end_of_document_is_content() {
        let idx = index("a\r");
        assert_eq!(idx.line_count(), 1);
        assert!(!idx.ends_with_newline());
        assert_eq!(idx.line_end(0).unwrap(), 2);
    }

    // ---- line_at ------------------------------------------------------------

    #[test]
    fn line_at_matches_a_naive_scan_at_every_offset() {
        for text in ["", "a", "\n", "a\n", "a\nb", "a\nb\n", "\n\na\n\n", "é\n日本語\nx"] {
            let idx = index(text);
            for offset in 0..=text.len() {
                assert_eq!(
                    idx.line_at(offset).unwrap(),
                    naive_line_at(text, offset),
                    "text {text:?} offset {offset}"
                );
            }
        }
    }

    #[test]
    fn line_at_accepts_the_end_offset() {
        let idx = index("a\nb\n");
        assert_eq!(idx.line_at(4).unwrap(), 1);
        let idx = index("a\nb");
        assert_eq!(idx.line_at(3).unwrap(), 1);
    }

    #[test]
    fn line_at_past_the_end_is_out_of_range() {
        let idx = index("a\nb\n");
        let err = idx.line_at(5).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::OutOfRange);
        assert_eq!(err.offset, Some(5));
        assert!(index("").line_at(1).is_err());
    }

    #[test]
    fn line_boundary_accessors_refuse_a_line_that_does_not_exist() {
        let idx = index("a\nb\n");
        for line in [2usize, 3, usize::MAX] {
            assert_eq!(code(&idx.line_start(line).unwrap_err()), TextErrorCode::OutOfRange);
            assert_eq!(code(&idx.line_end(line).unwrap_err()), TextErrorCode::OutOfRange);
            assert_eq!(code(&idx.line_span(line).unwrap_err()), TextErrorCode::OutOfRange);
        }
        // Even line 0 does not exist in an empty document.
        assert_eq!(code(&index("").line_start(0).unwrap_err()), TextErrorCode::OutOfRange);
    }

    // ---- span_of_lines ------------------------------------------------------

    #[test]
    fn span_of_lines_includes_the_terminator_so_a_rejoin_does_not_weld() {
        let text = "alpha\nbeta\ngamma\n";
        let idx = index(text);
        let span = idx.span_of_lines(LineSpan::new(1, 2)).unwrap();
        assert_eq!(span, ByteSpan::new(6, 11));
        assert_eq!(span.slice(text), Some("beta\n"));

        let mut rebuilt = String::new();
        rebuilt.push_str(&text[..span.start]);
        rebuilt.push_str("BETA\n");
        rebuilt.push_str(&text[span.end..]);
        assert_eq!(rebuilt, "alpha\nBETA\ngamma\n");

        // Deleting the range must not leave "alphagamma".
        let deleted = format!("{}{}", &text[..span.start], &text[span.end..]);
        assert_eq!(deleted, "alpha\ngamma\n");
    }

    #[test]
    fn span_of_lines_over_the_last_line_absorbs_the_trailing_terminator() {
        let text = "alpha\nbeta\n";
        let idx = index(text);
        let span = idx.span_of_lines(LineSpan::new(1, 2)).unwrap();
        assert_eq!(span, ByteSpan::new(6, 11));
        let deleted = format!("{}{}", &text[..span.start], &text[span.end..]);
        assert_eq!(deleted, "alpha\n");
    }

    #[test]
    fn span_of_lines_over_the_last_line_without_a_terminator() {
        let text = "alpha\nbeta";
        let idx = index(text);
        assert_eq!(idx.span_of_lines(LineSpan::new(1, 2)).unwrap(), ByteSpan::new(6, 10));
        assert_eq!(idx.span_of_lines(LineSpan::new(0, 2)).unwrap(), ByteSpan::new(0, 10));
    }

    #[test]
    fn span_of_lines_empty_range_is_an_insertion_point() {
        let text = "alpha\nbeta\n";
        let idx = index(text);
        assert_eq!(idx.span_of_lines(LineSpan::empty_at(0)).unwrap(), ByteSpan::new(0, 0));
        assert_eq!(idx.span_of_lines(LineSpan::empty_at(1)).unwrap(), ByteSpan::new(6, 6));
        // The append point is the one line index past the end.
        assert_eq!(idx.span_of_lines(LineSpan::empty_at(2)).unwrap(), ByteSpan::new(11, 11));
    }

    #[test]
    fn span_of_lines_whole_document() {
        let text = "a\nb\nc\n";
        let idx = index(text);
        let span = idx.span_of_lines(LineSpan::new(0, 3)).unwrap();
        assert_eq!(span.slice(text), Some(text));
    }

    #[test]
    fn span_of_lines_refuses_reversed_and_overlong_ranges() {
        let idx = index("a\nb\n");
        assert_eq!(
            code(&idx.span_of_lines(LineSpan::new(2, 1)).unwrap_err()),
            TextErrorCode::OutOfRange
        );
        assert_eq!(
            code(&idx.span_of_lines(LineSpan::new(0, 3)).unwrap_err()),
            TextErrorCode::OutOfRange
        );
        assert_eq!(
            code(&idx.span_of_lines(LineSpan::new(3, 3)).unwrap_err()),
            TextErrorCode::OutOfRange
        );
        // A saturating index must refuse, not overflow while decorating the
        // error with a 1-based line number.
        assert_eq!(
            code(&idx.span_of_lines(LineSpan::new(0, usize::MAX)).unwrap_err()),
            TextErrorCode::OutOfRange
        );
        assert_eq!(
            code(&idx.span_of_lines(LineSpan::new(usize::MAX, usize::MAX)).unwrap_err()),
            TextErrorCode::OutOfRange
        );
    }

    #[test]
    fn span_of_lines_round_trips_through_lines_of_span() {
        let text = "one\ntwo\nthree\nfour\n";
        let idx = index(text);
        for start in 0..=idx.line_count() {
            for end in start..=idx.line_count() {
                let lines = LineSpan::new(start, end);
                let span = idx.span_of_lines(lines).unwrap();
                let back = idx.lines_of_span(span).unwrap();
                let widened = idx.span_of_lines(back).unwrap();
                assert!(widened.contains_span(&span), "{lines} -> {span} -> {back} -> {widened}");
            }
        }
    }

    // ---- lines_of_span ------------------------------------------------------

    #[test]
    fn lines_of_span_covers_only_the_lines_touched() {
        let text = "alpha\nbeta\ngamma\n";
        let idx = index(text);
        assert_eq!(idx.lines_of_span(ByteSpan::new(0, 5)).unwrap(), LineSpan::new(0, 1));
        // Including the terminator must not pull in the next line.
        assert_eq!(idx.lines_of_span(ByteSpan::new(0, 6)).unwrap(), LineSpan::new(0, 1));
        // One byte further does.
        assert_eq!(idx.lines_of_span(ByteSpan::new(0, 7)).unwrap(), LineSpan::new(0, 2));
        assert_eq!(idx.lines_of_span(ByteSpan::new(6, 11)).unwrap(), LineSpan::new(1, 2));
        assert_eq!(idx.lines_of_span(ByteSpan::new(0, text.len())).unwrap(), LineSpan::new(0, 3));
    }

    #[test]
    fn lines_of_span_attributes_an_insertion_point_to_its_line() {
        let text = "alpha\nbeta\n";
        let idx = index(text);
        assert_eq!(idx.lines_of_span(ByteSpan::empty_at(0)).unwrap(), LineSpan::new(0, 1));
        assert_eq!(idx.lines_of_span(ByteSpan::empty_at(6)).unwrap(), LineSpan::new(1, 2));
        assert_eq!(idx.lines_of_span(ByteSpan::empty_at(11)).unwrap(), LineSpan::new(1, 2));
    }

    #[test]
    fn lines_of_span_refuses_reversed_and_overlong_spans() {
        let idx = index("a\nb\n");
        assert_eq!(
            code(&idx.lines_of_span(ByteSpan::new(3, 1)).unwrap_err()),
            TextErrorCode::OutOfRange
        );
        let err = idx.lines_of_span(ByteSpan::new(0, 9)).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::OutOfRange);
        assert_eq!(err.offset, Some(9));
    }

    // ---- position_at --------------------------------------------------------

    #[test]
    fn position_at_ascii() {
        let text = "alpha\nbeta\n";
        let idx = index(text);
        assert_eq!(idx.position_at(text, 0).unwrap(), Position::new(1, 1, 0));
        assert_eq!(idx.position_at(text, 4).unwrap(), Position::new(1, 5, 4));
        assert_eq!(idx.position_at(text, 5).unwrap(), Position::new(1, 6, 5));
        assert_eq!(idx.position_at(text, 6).unwrap(), Position::new(2, 1, 6));
    }

    #[test]
    fn position_at_counts_scalar_values_not_bytes() {
        let text = "é日本語x";
        let idx = index(text);
        assert_eq!(idx.position_at(text, 0).unwrap().column, 1);
        assert_eq!(idx.position_at(text, 2).unwrap().column, 2); // past "é" (2 bytes)
        assert_eq!(idx.position_at(text, 5).unwrap().column, 3); // past "日" (3 bytes)
        assert_eq!(idx.position_at(text, text.len()).unwrap().column, 6);
    }

    #[test]
    fn position_at_gives_a_combining_mark_its_own_column() {
        let text = COMBINING;
        assert_eq!(text.len(), 3);
        let idx = index(text);
        // Grapheme counting would say 2; scalar counting says 3.
        assert_eq!(idx.position_at(text, text.len()).unwrap().column, 3);
        assert_eq!(idx.position_at(text, 1).unwrap().column, 2);
    }

    #[test]
    fn position_at_counts_every_scalar_of_a_zwj_emoji() {
        let text = FAMILY;
        assert_eq!(text.len(), 25);
        let idx = index(text);
        // Seven scalars: four people and three zero-width joiners.
        assert_eq!(idx.position_at(text, text.len()).unwrap().column, 8);
    }

    #[test]
    fn position_at_refuses_an_offset_inside_a_character() {
        let text = "é\n";
        let idx = index(text);
        let err = idx.position_at(text, 1).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::NotCharBoundary);
        assert_eq!(err.offset, Some(1));
    }

    #[test]
    fn position_at_refuses_past_the_end() {
        let text = "ab\n";
        let idx = index(text);
        assert_eq!(code(&idx.position_at(text, 4).unwrap_err()), TextErrorCode::OutOfRange);
    }

    #[test]
    fn position_at_of_an_empty_document_is_the_start() {
        let idx = index("");
        assert_eq!(idx.position_at("", 0).unwrap(), Position::START);
        assert!(idx.position_at("", 1).is_err());
    }

    #[test]
    fn position_at_clamps_the_end_of_document_to_the_last_line_end() {
        // Pins the documented choice: the trailing newline is not a column.
        let text = "a\nb\n";
        let idx = index(text);
        let before = idx.position_at(text, 3).unwrap();
        let after = idx.position_at(text, 4).unwrap();
        assert_eq!(before, Position::new(2, 2, 3));
        assert_eq!(after, Position::new(2, 2, 4));
        assert_ne!(before.offset, after.offset);
    }

    #[test]
    fn position_at_refuses_a_different_document() {
        let idx = index("a\nb\n");
        let err = idx.position_at("a\nb\nc\n", 0).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::StaleBaseline);
    }

    // ---- offset_at ----------------------------------------------------------

    #[test]
    fn offset_at_is_the_inverse_of_position_at_within_a_line() {
        for text in ["a", "alpha\nbeta\ngamma", "é日本語\nx\n", "\n\nq\n"] {
            let idx = index(text);
            for offset in 0..=text.len() {
                if !text.is_char_boundary(offset) {
                    continue;
                }
                let pos = idx.position_at(text, offset).unwrap();
                let back = idx.offset_at(text, pos.line, pos.column).unwrap();
                let line_end =
                    if idx.line_count() == 0 { 0 } else { idx.line_end(pos.line - 1).unwrap() };
                assert_eq!(back, offset.min(line_end), "text {text:?} offset {offset}");
            }
        }
    }

    #[test]
    fn offset_at_clamps_a_column_past_the_line_end() {
        let text = "ab\ncd\n";
        let idx = index(text);
        assert_eq!(idx.offset_at(text, 1, 3).unwrap(), 2);
        assert_eq!(idx.offset_at(text, 1, 4).unwrap(), 2);
        assert_eq!(idx.offset_at(text, 1, usize::MAX).unwrap(), 2);
        assert_eq!(idx.offset_at(text, 2, 999).unwrap(), 5);
    }

    #[test]
    fn offset_at_refuses_a_line_past_the_end() {
        let text = "ab\ncd\n";
        let idx = index(text);
        let err = idx.offset_at(text, 3, 1).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::OutOfRange);
        assert_eq!(err.line, Some(3));
        assert_eq!(
            code(&idx.offset_at(text, usize::MAX, usize::MAX).unwrap_err()),
            TextErrorCode::OutOfRange
        );
        assert_eq!(
            code(&index("").offset_at("", usize::MAX, 1).unwrap_err()),
            TextErrorCode::OutOfRange
        );
    }

    #[test]
    fn offset_at_refuses_zero_coordinates() {
        let text = "ab\n";
        let idx = index(text);
        assert_eq!(code(&idx.offset_at(text, 0, 1).unwrap_err()), TextErrorCode::OutOfRange);
        assert_eq!(code(&idx.offset_at(text, 1, 0).unwrap_err()), TextErrorCode::OutOfRange);
    }

    #[test]
    fn offset_at_on_an_empty_document_accepts_only_line_one() {
        let idx = index("");
        assert_eq!(idx.offset_at("", 1, 1).unwrap(), 0);
        assert_eq!(idx.offset_at("", 1, 99).unwrap(), 0);
        assert_eq!(code(&idx.offset_at("", 2, 1).unwrap_err()), TextErrorCode::OutOfRange);
    }

    #[test]
    fn offset_at_always_lands_on_a_character_boundary() {
        let text = "é日本語\n👩‍🚀x\n";
        let idx = index(text);
        for line in 1..=idx.line_count() {
            for column in 1..40 {
                let offset = idx.offset_at(text, line, column).unwrap();
                assert!(text.is_char_boundary(offset), "line {line} column {column} -> {offset}");
            }
        }
    }

    #[test]
    fn offset_at_refuses_a_different_document() {
        let idx = index("a\nb\n");
        assert_eq!(code(&idx.offset_at("a\n", 1, 1).unwrap_err()), TextErrorCode::StaleBaseline);
    }

    // ---- limits -------------------------------------------------------------

    #[test]
    fn build_enforces_max_lines() {
        let text = "x\n".repeat(TextLimits::TINY.max_lines + 5);
        let err = LineIndex::build(&text, &TextLimits::TINY).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::LimitExceeded);
        assert!(err.detail.contains("lines"), "{}", err.detail);
    }

    #[test]
    fn build_admits_exactly_max_lines() {
        let text = "x\n".repeat(TextLimits::TINY.max_lines);
        let idx = LineIndex::build(&text, &TextLimits::TINY).unwrap();
        assert_eq!(idx.line_count(), TextLimits::TINY.max_lines);
    }

    #[test]
    fn build_enforces_max_line_bytes_on_a_terminated_line() {
        let mut text = "a".repeat(TextLimits::TINY.max_line_bytes + 1);
        text.push('\n');
        text.push_str("tail");
        let err = LineIndex::build(&text, &TextLimits::TINY).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::LimitExceeded);
        assert_eq!(err.line, Some(1));
    }

    #[test]
    fn build_enforces_max_line_bytes_on_the_unterminated_tail() {
        let mut text = String::from("short\n");
        text.push_str(&"b".repeat(TextLimits::TINY.max_line_bytes + 1));
        let err = LineIndex::build(&text, &TextLimits::TINY).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::LimitExceeded);
        assert_eq!(err.line, Some(2));
    }

    #[test]
    fn build_admits_exactly_max_line_bytes() {
        let text = "c".repeat(TextLimits::TINY.max_line_bytes);
        let idx = LineIndex::build(&text, &TextLimits::TINY).unwrap();
        assert_eq!(idx.line_count(), 1);
    }

    #[test]
    fn build_enforces_max_document_bytes() {
        let text = "d".repeat(TextLimits::TINY.max_document_bytes + 1);
        let err = LineIndex::build(&text, &TextLimits::TINY).unwrap_err();
        assert_eq!(code(&err), TextErrorCode::LimitExceeded);
        assert!(err.detail.contains("document"), "{}", err.detail);
    }

    #[test]
    fn build_unchecked_ignores_every_limit() {
        let text = "x\n".repeat(TextLimits::TINY.max_lines * 4);
        let idx = LineIndex::build_unchecked(&text);
        assert_eq!(idx.line_count(), TextLimits::TINY.max_lines * 4);
        assert!(LineIndex::build(&text, &TextLimits::TINY).is_err());
    }

    #[test]
    fn build_and_build_unchecked_agree_when_the_document_fits() {
        for text in ["", "a", "a\nb\n", "é\n日本語", "\r\n\r\n"] {
            assert_eq!(index(text), LineIndex::build_unchecked(text));
        }
    }

    // ---- split_lines / join_lines ------------------------------------------

    #[test]
    fn split_lines_matches_the_index() {
        for text in ["", "a", "\n", "a\n", "a\nb", "a\nb\n", "\n\n\n", "a\r\nb\r\n", "é\n日本語\n"]
        {
            let idx = index(text);
            let split = split_lines(text);
            assert_eq!(split.len(), idx.line_count(), "text {text:?}");
            for (line, content) in split.iter().enumerate() {
                assert_eq!(
                    idx.line_span(line).unwrap().slice(text),
                    Some(*content),
                    "text {text:?} line {line}"
                );
            }
        }
    }

    #[test]
    fn join_lines_round_trips_split_lines() {
        for text in [
            "",
            "a",
            "\n",
            "a\n",
            "a\nb",
            "a\nb\n",
            "\n\n\n",
            "a\r\nb",
            "é\n日本語\nx",
            "trailing spaces  \n\tand tabs\n",
        ] {
            let rejoined = join_lines(&split_lines(text), text.ends_with('\n'));
            assert_eq!(rejoined, text, "text {text:?}");
        }
    }

    #[test]
    fn join_lines_on_an_empty_slice_never_emits_a_terminator() {
        assert_eq!(join_lines(&[], false), "");
        assert_eq!(join_lines(&[], true), "");
    }

    #[test]
    fn join_lines_honours_the_trailing_flag() {
        assert_eq!(join_lines(&["a", "b"], false), "a\nb");
        assert_eq!(join_lines(&["a", "b"], true), "a\nb\n");
        assert_eq!(join_lines(&[""], true), "\n");
        assert_eq!(join_lines(&[""], false), "");
        assert_eq!(join_lines(&["", ""], true), "\n\n");
    }

    // ---- adversarial --------------------------------------------------------

    #[test]
    fn adversarial_interior_nul_is_ordinary_content() {
        // A NUL is not a terminator and must not truncate anything.
        let text = "a\u{0}b\nc\u{0}\n";
        let idx = index(text);
        assert_eq!(idx.line_count(), 2);
        assert_eq!(idx.line_span(0).unwrap().slice(text), Some("a\u{0}b"));
        assert_eq!(idx.line_span(1).unwrap().slice(text), Some("c\u{0}"));
        assert_eq!(join_lines(&split_lines(text), true), text);
    }

    #[test]
    fn adversarial_line_that_is_a_single_huge_character_run() {
        // Every byte multi-byte, no terminators: one line, and column counting
        // must not be fooled into byte arithmetic.
        let text = "日".repeat(500);
        let idx = index(&text);
        assert_eq!(idx.line_count(), 1);
        assert_eq!(idx.byte_len(), 1500);
        assert_eq!(idx.position_at(&text, 1500).unwrap().column, 501);
        assert_eq!(idx.offset_at(&text, 1, 501).unwrap(), 1500);
        assert_eq!(idx.offset_at(&text, 1, 250).unwrap(), 747);
    }

    #[test]
    fn adversarial_many_lines_stay_consistent() {
        let mut text = String::new();
        for n in 0..10_000usize {
            text.push_str(&n.to_string());
            text.push('\n');
        }
        let idx = index(&text);
        assert_eq!(idx.line_count(), 10_000);
        for line in [0usize, 1, 9, 4_321, 9_999] {
            let span = idx.line_span(line).unwrap();
            assert_eq!(span.slice(&text), Some(line.to_string().as_str()));
            assert_eq!(idx.line_at(span.start).unwrap(), line);
            assert_eq!(idx.position_at(&text, span.start).unwrap().line, line + 1);
        }
        assert_eq!(idx.line_at(text.len()).unwrap(), 9_999);
    }

    #[test]
    fn adversarial_alternating_empty_and_wide_lines() {
        let text = "\n👍\n\n👍👍\n";
        let idx = index(text);
        assert_eq!(idx.line_count(), 4);
        assert_eq!(idx.line_span(0).unwrap(), ByteSpan::new(0, 0));
        assert_eq!(idx.line_span(1).unwrap().slice(text), Some("👍"));
        assert_eq!(idx.line_span(2).unwrap(), ByteSpan::new(6, 6));
        assert_eq!(idx.line_span(3).unwrap().slice(text), Some("👍👍"));
        assert_eq!(idx.position_at(text, 6).unwrap(), Position::new(3, 1, 6));
        assert_eq!(idx.offset_at(text, 4, 3).unwrap(), 15);
    }

    #[test]
    fn every_offset_survives_the_whole_api_without_panicking() {
        let text = "α\nβγ\n\nδ";
        let idx = index(text);
        for offset in 0..=text.len() + 3 {
            let _ = idx.line_at(offset);
            let _ = idx.position_at(text, offset);
            let _ = idx.lines_of_span(ByteSpan::new(0, offset));
            let _ = idx.lines_of_span(ByteSpan::empty_at(offset));
        }
        for line in 0..idx.line_count() + 3 {
            let _ = idx.line_start(line);
            let _ = idx.line_end(line);
            let _ = idx.line_span(line);
            let _ = idx.span_of_lines(LineSpan::new(line, line + 1));
            for column in 0..8 {
                let _ = idx.offset_at(text, line, column);
            }
        }
    }
}

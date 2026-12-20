//! The textual unified diff: emitting it, and reading it back.
//!
//! This module is the crate's only wire format, so it is the only place where
//! being *byte-exact* matters more than being convenient. Two properties are
//! tested as laws rather than as examples:
//!
//! * `parse(format(d)) == d` — a patch this crate writes is a patch it can read
//!   back into the same structure. Without it, a review UI and a patch applier
//!   fed the same text disagree about what the patch says.
//! * `format(parse(t)) == t` — a patch read and rewritten is unchanged. Without
//!   it, a round trip through the kernel silently rewrites the user's patch, and
//!   the rewrite lands in a commit.
//!
//! Everything unusual below exists to keep one of those two true.
//!
//! ## Shape
//!
//! ```text
//! old mode 100644          (optional)
//! new mode 100755          (optional)
//! --- a/src/lib.rs
//! +++ b/src/lib.rs
//! @@ -4,6 +4,7 @@ fn main() {
//!  context
//! -removed
//! +added
//! \ No newline at end of file
//! ```
//!
//! A count of exactly 1 is written `@@ -4 +4 @@`, not `@@ -4,1 +4,1 @@`, because
//! that is what git writes and goldens are compared literally.
//!
//! ## Paths are stored verbatim
//!
//! [`FileHeader::old_path`] holds everything after `--- `, including the `a/`
//! prefix, and the formatter writes it back unchanged. Stripping `a/` on parse
//! and re-adding it on format would corrupt the two forms that do not carry it
//! — `/dev/null` and plain `diff -u` output — and corrupting a path is how a
//! patch gets applied to the wrong file.
//!
//! ## The envelope is LF, the content is whatever it is
//!
//! Lines of the diff are separated by `\n`. A `\r` is content: a CRLF document
//! diffs into body lines that end in `\r`, and they survive the round trip
//! byte-for-byte. A diff file whose own header lines end in CRLF is rejected
//! rather than silently repaired, because "repairing" it would mean deciding
//! which `\r` bytes belong to the file and which to the patch.

use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use crate::diff::hunk::{Hunk, HunkLine, HunkLineKind};
use crate::error::{TextError, TextResult};
use crate::limits::TextLimits;
use crate::span::LineSpan;

/// The exact marker git writes for a file whose last line has no terminator.
///
/// Matched literally on parse. Accepting near-misses would mean re-emitting
/// something the input did not contain, and the marker is the one line in a
/// patch whose presence changes the resulting file's final byte.
const NO_NEWLINE_MARKER: &str = "\\ No newline at end of file";

/// The `---` / `+++` pair, plus the mode lines git puts above them.
///
/// Paths are stored exactly as they appear in the text — see the module docs
/// for why the `a/` and `b/` prefixes are the caller's business, not this
/// module's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHeader {
    /// Everything after `--- `, verbatim.
    pub old_path: String,
    /// Everything after `+++ `, verbatim.
    pub new_path: String,
    /// The `old mode 100644` value, when the patch carries one.
    pub old_mode: Option<String>,
    /// The `new mode 100755` value, when the patch carries one.
    pub new_mode: Option<String>,
}

impl FileHeader {
    /// Builds a header with no mode lines, the shape almost every caller wants.
    pub fn new(old_path: impl Into<String>, new_path: impl Into<String>) -> Self {
        Self {
            old_path: old_path.into(),
            new_path: new_path.into(),
            old_mode: None,
            new_mode: None,
        }
    }
}

/// One file's worth of unified diff.
///
/// The two no-newline flags are file-level rather than per-line because that is
/// what they mean: a file either ends with a terminator or it does not. Where
/// the marker is *printed* is derived — it follows the last old-side line and
/// the last new-side line of the final hunk — so the two flags cannot drift out
/// of agreement with the body the way a per-line flag would.
///
/// A flag is only representable when the final hunk actually reaches that
/// side's last line, which is exactly when a real diff would carry the marker.
/// Setting `no_newline_at_eof_old` on a diff whose final hunk has no old-side
/// line produces text that parses back with the flag cleared.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedDiff {
    pub header: FileHeader,
    pub hunks: Vec<Hunk>,
    /// The old file's last line has no trailing newline.
    pub no_newline_at_eof_old: bool,
    /// The new file's last line has no trailing newline.
    pub no_newline_at_eof_new: bool,
}

/// Serializes a diff to the textual unified format.
///
/// Infallible on purpose: a `Hunk` that reached this point has already been
/// through [`Hunk::validate`] at the boundary that produced it, and a formatter
/// that can fail forces every caller to handle an error that only fires on a
/// bug. What it cannot do is invent — the header counts are taken from the line
/// spans, so a hunk whose spans disagree with its body serializes to a patch
/// that will be rejected the moment anything reads it back.
pub fn format_unified_diff(diff: &UnifiedDiff) -> String {
    let mut out = String::with_capacity(estimate_size(diff));
    let header = &diff.header;
    if let Some(mode) = &header.old_mode {
        out.push_str("old mode ");
        out.push_str(mode);
        out.push('\n');
    }
    if let Some(mode) = &header.new_mode {
        out.push_str("new mode ");
        out.push_str(mode);
        out.push('\n');
    }
    out.push_str("--- ");
    out.push_str(&header.old_path);
    out.push('\n');
    out.push_str("+++ ");
    out.push_str(&header.new_path);
    out.push('\n');

    let final_hunk = diff.hunks.len().checked_sub(1);
    for (index, hunk) in diff.hunks.iter().enumerate() {
        push_hunk_header(&mut out, hunk);
        let is_final = final_hunk == Some(index);
        let old_marker = if is_final && diff.no_newline_at_eof_old {
            last_line_on_side(hunk, HunkLineKind::Deleted)
        } else {
            None
        };
        let new_marker = if is_final && diff.no_newline_at_eof_new {
            last_line_on_side(hunk, HunkLineKind::Inserted)
        } else {
            None
        };
        for (line_index, line) in hunk.lines.iter().enumerate() {
            out.push(line.kind.prefix());
            out.push_str(&line.text);
            out.push('\n');
            // One marker per position: when the final line is context it is the
            // last line of both sides, and git prints the marker once.
            if old_marker == Some(line_index) || new_marker == Some(line_index) {
                out.push_str(NO_NEWLINE_MARKER);
                out.push('\n');
            }
        }
    }
    out
}

/// Parses exactly one file's unified diff.
///
/// Rejects trailing content rather than ignoring it: a caller that hands this
/// function a two-file patch has made a mistake that
/// [`parse_multi_file_diff`] fixes, and silently dropping the second file would
/// turn that mistake into a half-applied change set.
///
/// Every refusal is [`crate::TextErrorCode::MalformedDiff`] with the 1-based
/// line number of the offending line in both the message and
/// [`TextError::line`], because the caller's next move is to show the user
/// where their patch is wrong.
pub fn parse_unified_diff(text: &str, limits: &TextLimits) -> TextResult<UnifiedDiff> {
    let mut reader = Reader::new(text, limits)?;
    let diff = parse_entry(&mut reader, limits)?;
    if let Some(line) = reader.peek() {
        let line_no = reader.line_no();
        return Err(TextError::malformed_diff(format!(
            "line {line_no}: trailing content after the diff: {}; use parse_multi_file_diff for a multi-file patch",
            snippet(line)
        ))
        .at_line(line_no));
    }
    Ok(diff)
}

/// Parses a patch that may cover several files.
///
/// The split is not a search for `diff --git` or `--- ` in the text. It cannot
/// be: a deleted line whose content begins `-- ` serializes to `--- ...`, and a
/// textual split would tear a hunk in half at exactly that line. Instead the
/// parser walks the patch sequentially and only treats a boundary marker as a
/// boundary once the current hunk's declared line counts are satisfied, which
/// is the only definition that cannot lose a file or invent one.
///
/// Blank lines between files are skipped; anything else between them must still
/// lead to a `--- ` header, so a truncated or corrupted patch is refused rather
/// than silently yielding the files that happened to parse.
pub fn parse_multi_file_diff(text: &str, limits: &TextLimits) -> TextResult<Vec<UnifiedDiff>> {
    let mut reader = Reader::new(text, limits)?;
    let mut files = Vec::new();
    while !reader.at_end() {
        reader.skip_blank_lines();
        if reader.at_end() {
            break;
        }
        let before = reader.index;
        files.push(parse_entry(&mut reader, limits)?);
        if reader.index == before {
            // Unreachable while `parse_entry` consumes its two header lines,
            // but a loop whose termination depends on another function's
            // behaviour gets its own guard rather than a comment.
            let line_no = reader.line_no();
            return Err(TextError::malformed_diff(format!(
                "line {line_no}: the parser stopped making progress"
            ))
            .at_line(line_no));
        }
    }
    Ok(files)
}

// ---------------------------------------------------------------------------
// Formatting internals
// ---------------------------------------------------------------------------

fn estimate_size(diff: &UnifiedDiff) -> usize {
    let body: usize = diff
        .hunks
        .iter()
        .map(|hunk| {
            // 24 bytes covers `@@ -nnn,nn +nnn,nn @@`; the per-line 2 covers the
            // prefix character and the newline.
            24 + hunk.lines.iter().map(|line| line.text.len() + 2).sum::<usize>()
        })
        .sum();
    diff.header.old_path.len() + diff.header.new_path.len() + 32 + body
}

fn push_hunk_header(out: &mut String, hunk: &Hunk) {
    let (old_start, old_count) = hunk.old_lines.to_one_based();
    let (new_start, new_count) = hunk.new_lines.to_one_based();
    out.push_str("@@ -");
    push_range(out, old_start, old_count);
    out.push_str(" +");
    push_range(out, new_start, new_count);
    out.push_str(" @@");
    if let Some(heading) = &hunk.section_heading {
        out.push(' ');
        out.push_str(heading);
    }
    out.push('\n');
}

/// Writes `start,count`, or bare `start` when the count is exactly 1.
///
/// git omits `,1`, and a golden comparison against git output fails on the
/// three extra bytes. The `Result` from `write!` into a `String` is discarded
/// deliberately: `String`'s `fmt::Write` implementation cannot fail.
fn push_range(out: &mut String, start: usize, count: usize) {
    let _ = write!(out, "{start}");
    if count != 1 {
        let _ = write!(out, ",{count}");
    }
}

/// Index of the last line belonging to the side that `changed` names, where
/// `Deleted` selects the old side and `Inserted` the new one; context lines
/// count for both.
fn last_line_on_side(hunk: &Hunk, changed: HunkLineKind) -> Option<usize> {
    hunk.lines
        .iter()
        .enumerate()
        .rev()
        .find(|(_, line)| line.kind == changed || line.kind == HunkLineKind::Context)
        .map(|(index, _)| index)
}

// ---------------------------------------------------------------------------
// Parsing internals
// ---------------------------------------------------------------------------

/// A no-newline marker and the body line it was attached to.
///
/// Resolution is deferred to the end of the file entry because the marker's
/// meaning depends on whether its line is the last one of its side in the last
/// hunk — a fact that is not known while that hunk is still being read.
struct Marker {
    hunk: usize,
    line: usize,
    source: usize,
}

struct Reader<'a> {
    lines: Vec<&'a str>,
    index: usize,
}

impl<'a> Reader<'a> {
    fn new(text: &'a str, limits: &TextLimits) -> TextResult<Self> {
        limits.check_document(text.len())?;
        let mut lines: Vec<&str> = text.split('\n').collect();
        // A trailing newline terminates the last line; it does not begin an
        // empty one. Without this the last hunk of every well-formed patch
        // would be followed by a phantom prefix-less line.
        if lines.last() == Some(&"") {
            lines.pop();
        }
        limits.check_lines(lines.len())?;
        Ok(Self { lines, index: 0 })
    }

    fn peek(&self) -> Option<&'a str> {
        self.lines.get(self.index).copied()
    }

    fn take(&mut self) -> Option<&'a str> {
        let line = self.peek();
        if line.is_some() {
            self.index += 1;
        }
        line
    }

    fn advance(&mut self) {
        self.index += 1;
    }

    fn skip_blank_lines(&mut self) {
        while self.peek() == Some("") {
            self.index += 1;
        }
    }

    /// 1-based number of the line `peek` would return, or one past the last
    /// line at end of input.
    fn line_no(&self) -> usize {
        self.index + 1
    }

    fn at_end(&self) -> bool {
        self.index >= self.lines.len()
    }
}

fn parse_entry(reader: &mut Reader<'_>, limits: &TextLimits) -> TextResult<UnifiedDiff> {
    let mut old_mode: Option<String> = None;
    let mut new_mode: Option<String> = None;

    // Preamble. `diff --git`, `index`, `similarity index`, and rename lines are
    // skipped rather than rejected: they are real git output that carries no
    // information this crate applies, and refusing them would make the kernel
    // unable to read the patches the product actually receives. They are not
    // re-emitted, which is why the round-trip law is stated over canonical text.
    let old_path = loop {
        let Some(line) = reader.peek() else {
            let line_no = reader.line_no();
            return Err(TextError::malformed_diff(format!(
                "line {line_no}: expected a `--- ` file header before the end of input"
            ))
            .at_line(line_no));
        };
        if let Some(path) = line.strip_prefix("--- ") {
            reader.advance();
            break path.to_owned();
        }
        if line.starts_with("@@ ") {
            let line_no = reader.line_no();
            return Err(TextError::malformed_diff(format!(
                "line {line_no}: hunk header before any `--- ` file header"
            ))
            .at_line(line_no));
        }
        if let Some(mode) = line.strip_prefix("old mode ") {
            old_mode = Some(mode.to_owned());
        } else if let Some(mode) = line.strip_prefix("new mode ") {
            new_mode = Some(mode.to_owned());
        }
        reader.advance();
    };

    let new_path = {
        let line_no = reader.line_no();
        match reader.peek() {
            Some(line) => match line.strip_prefix("+++ ") {
                Some(path) => {
                    reader.advance();
                    path.to_owned()
                }
                None => {
                    return Err(TextError::malformed_diff(format!(
                        "line {line_no}: expected a `+++ ` header after `--- `, found {}",
                        snippet(line)
                    ))
                    .at_line(line_no));
                }
            },
            None => {
                return Err(TextError::malformed_diff(format!(
                    "line {line_no}: expected a `+++ ` header after `--- ` before the end of input"
                ))
                .at_line(line_no));
            }
        }
    };

    let mut hunks: Vec<Hunk> = Vec::new();
    let mut markers: Vec<Marker> = Vec::new();
    let mut previous_old_end = 0usize;
    let mut previous_new_end = 0usize;

    while let Some(line) = reader.peek() {
        if !line.starts_with("@@ ") {
            break;
        }
        let header_line = reader.line_no();
        if hunks.len() >= limits.max_hunks {
            return Err(TextError::limit_exceeded(format!(
                "diff carries more than {} hunks",
                limits.max_hunks
            ))
            .at_line(header_line));
        }
        let hunk = parse_hunk(reader, hunks.len(), &mut markers)?;
        if hunk.old_lines.start < previous_old_end || hunk.new_lines.start < previous_new_end {
            return Err(TextError::malformed_diff(format!(
                "line {header_line}: hunk starts at old line {} / new line {} but the previous hunk ends at {previous_old_end} / {previous_new_end}",
                hunk.old_lines.start, hunk.new_lines.start
            ))
            .at_line(header_line));
        }
        previous_old_end = hunk.old_lines.end;
        previous_new_end = hunk.new_lines.end;
        hunks.push(hunk);
    }

    let (no_newline_at_eof_old, no_newline_at_eof_new) = resolve_markers(&hunks, &markers)?;

    Ok(UnifiedDiff {
        header: FileHeader { old_path, new_path, old_mode, new_mode },
        hunks,
        no_newline_at_eof_old,
        no_newline_at_eof_new,
    })
}

/// Turns recorded marker positions back into the two file-level flags.
///
/// A marker anywhere other than the last old-side or last new-side line of the
/// last hunk is refused. It cannot be re-emitted from the flags, so accepting it
/// would break `format(parse(t)) == t` — and a patch that claims a mid-file line
/// has no terminator is describing a file that cannot exist.
fn resolve_markers(hunks: &[Hunk], markers: &[Marker]) -> TextResult<(bool, bool)> {
    if markers.is_empty() {
        return Ok((false, false));
    }
    let Some(final_index) = hunks.len().checked_sub(1) else {
        let source = markers[0].source;
        return Err(TextError::malformed_diff(format!(
            "line {source}: no-newline marker outside any hunk"
        ))
        .at_line(source));
    };
    let final_hunk = &hunks[final_index];
    let old_position = last_line_on_side(final_hunk, HunkLineKind::Deleted);
    let new_position = last_line_on_side(final_hunk, HunkLineKind::Inserted);

    let mut no_old = false;
    let mut no_new = false;
    for marker in markers {
        let mut placed = false;
        if marker.hunk == final_index && Some(marker.line) == old_position {
            no_old = true;
            placed = true;
        }
        if marker.hunk == final_index && Some(marker.line) == new_position {
            no_new = true;
            placed = true;
        }
        if !placed {
            return Err(TextError::malformed_diff(format!(
                "line {}: no-newline marker does not follow the final line of either side",
                marker.source
            ))
            .at_line(marker.source));
        }
    }
    Ok((no_old, no_new))
}

fn parse_hunk(
    reader: &mut Reader<'_>,
    hunk_index: usize,
    markers: &mut Vec<Marker>,
) -> TextResult<Hunk> {
    let header_line = reader.line_no();
    let Some(header) = reader.take() else {
        return Err(TextError::malformed_diff(format!(
            "line {header_line}: expected a hunk header"
        ))
        .at_line(header_line));
    };
    let Some(rest) = header.strip_prefix("@@ ") else {
        return Err(TextError::malformed_diff(format!(
            "line {header_line}: expected a hunk header, found {}",
            snippet(header)
        ))
        .at_line(header_line));
    };
    let (old_span, new_span, section_heading) = parse_hunk_header(rest, header_line)?;

    let mut lines: Vec<HunkLine> = Vec::new();
    let mut old_seen = 0usize;
    let mut new_seen = 0usize;

    while old_seen < old_span.len() || new_seen < new_span.len() {
        let line_no = reader.line_no();
        let Some(line) = reader.take() else {
            return Err(truncated(
                header_line,
                &old_span,
                &new_span,
                old_seen,
                new_seen,
                "the end of input",
            ));
        };
        // `--- ` and `+++ ` are deliberately absent from this test: a deleted
        // line whose content starts with `-- ` is spelled `--- ...`, so treating
        // it as a section boundary would cut a hunk in half. `@@ ` and
        // `diff --git ` cannot be body lines, because neither `@` nor `d` is a
        // prefix character.
        if line.starts_with("@@ ") || line.starts_with("diff --git ") {
            return Err(truncated(
                header_line,
                &old_span,
                &new_span,
                old_seen,
                new_seen,
                &format!("line {line_no}"),
            ));
        }
        let mut characters = line.chars();
        let Some(prefix) = characters.next() else {
            return Err(TextError::malformed_diff(format!(
                "line {line_no}: hunk body line is empty; a context line is written as a single space"
            ))
            .at_line(line_no));
        };
        if prefix == '\\' {
            record_marker(line, line_no, hunk_index, lines.len(), markers)?;
            continue;
        }
        let Some(kind) = HunkLineKind::from_prefix(prefix) else {
            return Err(TextError::malformed_diff(format!(
                "line {line_no}: hunk body line starts with {prefix:?}, expected ' ', '-', '+' or '\\'"
            ))
            .at_line(line_no));
        };
        if kind.on_old_side() {
            old_seen += 1;
        }
        if kind.on_new_side() {
            new_seen += 1;
        }
        if old_seen > old_span.len() || new_seen > new_span.len() {
            return Err(TextError::malformed_diff(format!(
                "line {line_no}: hunk at line {header_line} declares {} old and {} new lines, but the body already holds {old_seen} and {new_seen}",
                old_span.len(),
                new_span.len()
            ))
            .at_line(line_no));
        }
        lines.push(HunkLine::new(kind, characters.as_str()));
    }

    // A marker for the final line arrives after the counts are satisfied, so it
    // cannot be picked up by the loop above.
    while let Some(line) = reader.peek() {
        if !line.starts_with('\\') {
            break;
        }
        let line_no = reader.line_no();
        reader.advance();
        record_marker(line, line_no, hunk_index, lines.len(), markers)?;
    }

    if let Some(line) = reader.peek() {
        // A `--- ` line here is the next file's header, not a deleted line: the
        // counts are already satisfied.
        if !line.starts_with("--- ") && matches!(line.chars().next(), Some(' ' | '-' | '+')) {
            let line_no = reader.line_no();
            return Err(TextError::malformed_diff(format!(
                "line {line_no}: hunk at line {header_line} declares {} old and {} new lines but the body continues",
                old_span.len(),
                new_span.len()
            ))
            .at_line(line_no));
        }
    }

    let hunk = Hunk { old_lines: old_span, new_lines: new_span, lines, section_heading };
    // The header's counts and the body's counts were tracked separately above;
    // this is the assertion that they agreed.
    hunk.validate().map_err(|error| {
        TextError::malformed_diff(format!("line {header_line}: {}", error.detail))
            .at_line(header_line)
    })?;
    Ok(hunk)
}

fn record_marker(
    line: &str,
    line_no: usize,
    hunk_index: usize,
    lines_so_far: usize,
    markers: &mut Vec<Marker>,
) -> TextResult<()> {
    if line != NO_NEWLINE_MARKER {
        return Err(TextError::malformed_diff(format!(
            "line {line_no}: expected {NO_NEWLINE_MARKER:?}, found {}",
            snippet(line)
        ))
        .at_line(line_no));
    }
    let Some(attached) = lines_so_far.checked_sub(1) else {
        return Err(TextError::malformed_diff(format!(
            "line {line_no}: no-newline marker before the first line of its hunk"
        ))
        .at_line(line_no));
    };
    markers.push(Marker { hunk: hunk_index, line: attached, source: line_no });
    Ok(())
}

fn truncated(
    header_line: usize,
    old_span: &LineSpan,
    new_span: &LineSpan,
    old_seen: usize,
    new_seen: usize,
    stopped_at: &str,
) -> TextError {
    TextError::malformed_diff(format!(
        "line {header_line}: hunk declares {} old and {} new lines but the body stops at {stopped_at} with {old_seen} and {new_seen}",
        old_span.len(),
        new_span.len()
    ))
    .at_line(header_line)
}

/// Parses `-l[,s] +l[,s] @@[ heading]` — everything after the opening `@@ `.
fn parse_hunk_header(
    rest: &str,
    line_no: usize,
) -> TextResult<(LineSpan, LineSpan, Option<String>)> {
    let mut position = 0usize;
    take_literal(rest, &mut position, "-", line_no)?;
    let old_start = take_usize(rest, &mut position, line_no)?;
    let old_count = take_optional_count(rest, &mut position, line_no)?;
    take_literal(rest, &mut position, " +", line_no)?;
    let new_start = take_usize(rest, &mut position, line_no)?;
    let new_count = take_optional_count(rest, &mut position, line_no)?;
    take_literal(rest, &mut position, " @@", line_no)?;

    let trailer = &rest[position..];
    let section_heading = if trailer.is_empty() {
        None
    } else if let Some(heading) = trailer.strip_prefix(' ') {
        // Exactly one space is the separator the formatter wrote; everything
        // after it, including further spaces, is the heading.
        Some(heading.to_owned())
    } else {
        return Err(TextError::malformed_diff(format!(
            "line {line_no}: unexpected text after the closing `@@`: {}",
            snippet(trailer)
        ))
        .at_line(line_no));
    };

    let old_span = span_from_header(old_start, old_count, line_no, "old")?;
    let new_span = span_from_header(new_start, new_count, line_no, "new")?;
    Ok((old_span, new_span, section_heading))
}

/// Converts a 1-based `start,count` pair back to a 0-based half-open span.
///
/// A count of zero is the insertion/deletion convention: `-5,0` means "between
/// old lines 5 and 6", so the 0-based span is the empty span at 5 and `start`
/// is *not* decremented. Getting this backwards places every insertion one line
/// off, which is why the empty case is spelled out rather than folded into the
/// general arithmetic.
fn span_from_header(
    start: usize,
    count: usize,
    line_no: usize,
    side: &str,
) -> TextResult<LineSpan> {
    if count == 0 {
        return Ok(LineSpan::new(start, start));
    }
    let Some(zero_based) = start.checked_sub(1) else {
        return Err(TextError::malformed_diff(format!(
            "line {line_no}: {side} side starts at line 0 but declares {count} lines; line numbers are 1-based"
        ))
        .at_line(line_no));
    };
    let Some(end) = zero_based.checked_add(count) else {
        return Err(TextError::malformed_diff(format!(
            "line {line_no}: {side} side range {start},{count} overflows"
        ))
        .at_line(line_no));
    };
    Ok(LineSpan::new(zero_based, end))
}

fn take_optional_count(text: &str, position: &mut usize, line_no: usize) -> TextResult<usize> {
    if text[*position..].starts_with(',') {
        *position += 1;
        take_usize(text, position, line_no)
    } else {
        // git omits `,1`; an absent count means exactly one line.
        Ok(1)
    }
}

fn take_literal(text: &str, position: &mut usize, literal: &str, line_no: usize) -> TextResult<()> {
    if text[*position..].starts_with(literal) {
        *position += literal.len();
        Ok(())
    } else {
        Err(TextError::malformed_diff(format!(
            "line {line_no}: expected {literal:?} in the hunk header, found {}",
            snippet(&text[*position..])
        ))
        .at_line(line_no))
    }
}

/// Reads a decimal number, refusing one that does not fit a `usize`.
///
/// The refusal matters: a header of `@@ -99999999999999999999,1 +1 @@` that
/// wrapped silently would address a line that is not the line the patch author
/// meant, and the patch would apply somewhere.
fn take_usize(text: &str, position: &mut usize, line_no: usize) -> TextResult<usize> {
    let bytes = text.as_bytes();
    let start = *position;
    let mut value: usize = 0;
    while *position < bytes.len() && bytes[*position].is_ascii_digit() {
        let digit = usize::from(bytes[*position] - b'0');
        value = value.checked_mul(10).and_then(|scaled| scaled.checked_add(digit)).ok_or_else(
            || {
                TextError::malformed_diff(format!(
                    "line {line_no}: hunk header line number overflows a usize"
                ))
                .at_line(line_no)
            },
        )?;
        *position += 1;
    }
    if *position == start {
        return Err(TextError::malformed_diff(format!(
            "line {line_no}: expected a line number in the hunk header, found {}",
            snippet(&text[start..])
        ))
        .at_line(line_no));
    }
    Ok(value)
}

/// Quotes a fragment of input for an error message, capped so a minified line
/// cannot turn a diagnostic into a megabyte of log.
fn snippet(line: &str) -> String {
    const MAX_CHARS: usize = 60;
    match line.char_indices().nth(MAX_CHARS) {
        None => format!("{line:?}"),
        Some((offset, _)) => format!("{:?}...", &line[..offset]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::hunk::group_hunks;
    use crate::diff::myers::diff_lines;
    use crate::diff::DiffOptions;
    use crate::error::TextErrorCode;

    fn body(spec: &[&str]) -> Vec<HunkLine> {
        spec.iter()
            .map(|line| {
                let mut characters = line.chars();
                let prefix = characters.next().expect("test line needs a prefix");
                let kind = HunkLineKind::from_prefix(prefix).expect("valid prefix");
                HunkLine::new(kind, characters.as_str())
            })
            .collect()
    }

    /// Builds a hunk whose spans are derived from its body, so a test can never
    /// accidentally assert against a hunk that violates the invariant.
    fn make_hunk(old_start: usize, new_start: usize, spec: &[&str], heading: Option<&str>) -> Hunk {
        let lines = body(spec);
        let old_count = lines.iter().filter(|line| line.kind.on_old_side()).count();
        let new_count = lines.iter().filter(|line| line.kind.on_new_side()).count();
        let hunk = Hunk {
            old_lines: LineSpan::new(old_start, old_start + old_count),
            new_lines: LineSpan::new(new_start, new_start + new_count),
            lines,
            section_heading: heading.map(str::to_owned),
        };
        hunk.validate().expect("test hunk must satisfy the invariant");
        hunk
    }

    fn diff_of(header: FileHeader, hunks: Vec<Hunk>) -> UnifiedDiff {
        UnifiedDiff { header, hunks, no_newline_at_eof_old: false, no_newline_at_eof_new: false }
    }

    /// The round-trip table. Every entry exercises a shape that has its own
    /// failure mode in either the formatter or the parser.
    fn table() -> Vec<UnifiedDiff> {
        vec![
            // 1. A header with no hunks at all (a mode-only change, or an empty diff).
            diff_of(FileHeader::new("a/empty.txt", "b/empty.txt"), Vec::new()),
            // 2. A one-line replacement: exercises the omitted `,1` on both sides.
            diff_of(
                FileHeader::new("a/one.txt", "b/one.txt"),
                vec![make_hunk(0, 0, &["-old", "+new"], None)],
            ),
            // 3. Pure insertion into an empty file: `@@ -0,0 +1,3 @@`.
            diff_of(
                FileHeader::new("/dev/null", "b/created.txt"),
                vec![make_hunk(0, 0, &["+one", "+two", "+three"], None)],
            ),
            // 4. Pure deletion down to nothing: `@@ -1,3 +0,0 @@`.
            diff_of(
                FileHeader::new("a/removed.txt", "/dev/null"),
                vec![make_hunk(0, 0, &["-one", "-two", "-three"], None)],
            ),
            // 5. Insertion in the middle with no context: `-5,0`.
            diff_of(
                FileHeader::new("a/mid.txt", "b/mid.txt"),
                vec![make_hunk(5, 5, &["+appended"], None)],
            ),
            // 6. Context on both sides, multi-digit counts.
            diff_of(
                FileHeader::new("a/big.rs", "b/big.rs"),
                vec![make_hunk(
                    100,
                    100,
                    &[" ctx1", " ctx2", " ctx3", "-gone", "+here", " ctx4", " ctx5", " ctx6"],
                    None,
                )],
            ),
            // 7. A section heading.
            diff_of(
                FileHeader::new("a/src/lib.rs", "b/src/lib.rs"),
                vec![make_hunk(3, 3, &[" a", "-b", "+c", " d"], Some("fn main() {"))],
            ),
            // 8. Three hunks in one file.
            diff_of(
                FileHeader::new("a/three.txt", "b/three.txt"),
                vec![
                    make_hunk(0, 0, &["-a", "+A", " b"], None),
                    make_hunk(10, 10, &[" c", "-d", "+D"], Some("struct S;")),
                    make_hunk(40, 40, &["+tail"], None),
                ],
            ),
            // 9. No newline at the end of the old file only (lines appended after it).
            UnifiedDiff {
                header: FileHeader::new("a/append.txt", "b/append.txt"),
                hunks: vec![make_hunk(2, 2, &[" last", "+added"], None)],
                no_newline_at_eof_old: true,
                no_newline_at_eof_new: false,
            },
            // 10. No newline at the end of the new file only.
            UnifiedDiff {
                header: FileHeader::new("a/strip.txt", "b/strip.txt"),
                hunks: vec![make_hunk(0, 0, &[" keep", "-old", "+new"], None)],
                no_newline_at_eof_old: false,
                no_newline_at_eof_new: true,
            },
            // 11. Neither file ends with a newline, and the final line is shared
            //     context: exactly one marker is printed.
            UnifiedDiff {
                header: FileHeader::new("a/both.txt", "b/both.txt"),
                hunks: vec![make_hunk(0, 0, &["-changed", "+altered", " tail"], None)],
                no_newline_at_eof_old: true,
                no_newline_at_eof_new: true,
            },
            // 12. Both flags with distinct final lines: two markers.
            UnifiedDiff {
                header: FileHeader::new("a/two-markers.txt", "b/two-markers.txt"),
                hunks: vec![make_hunk(0, 0, &[" keep", "-old", "+new"], None)],
                no_newline_at_eof_old: true,
                no_newline_at_eof_new: true,
            },
            // 13. CRLF content: the `\r` belongs to the line, the `\n` to the patch.
            diff_of(
                FileHeader::new("a/crlf.txt", "b/crlf.txt"),
                vec![make_hunk(0, 0, &[" alpha\r", "-beta\r", "+BETA\r", " gamma\r"], None)],
            ),
            // 14. Unicode: CJK, a combining mark, an emoji with a variation selector.
            diff_of(
                FileHeader::new("a/日本.txt", "b/日本.txt"),
                vec![make_hunk(
                    0,
                    0,
                    &[" 日本語", "-e\u{0301}clair", "+e\u{0301}clair 🌍\u{FE0F}", " ünïcödé"],
                    Some("// 見出し"),
                )],
            ),
            // 15. A deleted line whose content begins `-- `, which serializes to a
            //     line that looks exactly like a file header.
            diff_of(
                FileHeader::new("a/tricky.sql", "b/tricky.sql"),
                vec![make_hunk(
                    0,
                    0,
                    &[" SELECT 1;", "--- legacy comment", "+++ new comment"],
                    None,
                )],
            ),
            // 16. Both mode lines.
            diff_of(
                FileHeader {
                    old_path: "a/script.sh".to_owned(),
                    new_path: "b/script.sh".to_owned(),
                    old_mode: Some("100644".to_owned()),
                    new_mode: Some("100755".to_owned()),
                },
                vec![make_hunk(0, 0, &["-#!/bin/sh", "+#!/usr/bin/env bash"], None)],
            ),
            // 17. Only one mode line.
            diff_of(
                FileHeader {
                    old_path: "a/only.sh".to_owned(),
                    new_path: "b/only.sh".to_owned(),
                    old_mode: None,
                    new_mode: Some("100755".to_owned()),
                },
                Vec::new(),
            ),
            // 18. Paths with spaces, and a heading with spacing of its own.
            diff_of(
                FileHeader::new(
                    "a/dir with spaces/file name.txt",
                    "b/dir with spaces/file name.txt",
                ),
                vec![make_hunk(0, 0, &["-x", "+y"], Some("impl  Thing  "))],
            ),
            // 19. Context-only hunk: no changes, but a legal window, and the two
            //     sides sit at different offsets.
            diff_of(
                FileHeader::new("a/ctx.txt", "b/ctx.txt"),
                vec![make_hunk(7, 9, &[" only context"], None)],
            ),
            // 20. Empty lines as content on every side.
            diff_of(
                FileHeader::new("a/blank.txt", "b/blank.txt"),
                vec![make_hunk(0, 0, &[" ", "-", "+", " "], None)],
            ),
        ]
    }

    #[test]
    fn the_table_covers_at_least_fifteen_shapes() {
        assert!(table().len() >= 15);
    }

    #[test]
    fn parse_of_format_is_the_identity_over_the_table() {
        for (index, diff) in table().iter().enumerate() {
            let text = format_unified_diff(diff);
            let parsed = parse_unified_diff(&text, &TextLimits::DEFAULT)
                .unwrap_or_else(|error| panic!("diff {index} failed to parse: {error}\n{text}"));
            assert_eq!(&parsed, diff, "diff {index} changed under parse(format(d))\n{text}");
        }
    }

    #[test]
    fn format_of_parse_is_the_identity_over_the_table() {
        for (index, diff) in table().iter().enumerate() {
            let text = format_unified_diff(diff);
            let parsed = parse_unified_diff(&text, &TextLimits::DEFAULT).expect("parse");
            let again = format_unified_diff(&parsed);
            assert_eq!(again, text, "diff {index} changed under format(parse(t))");
        }
    }

    #[test]
    fn a_count_of_one_omits_the_comma() {
        let diff =
            diff_of(FileHeader::new("a/f", "b/f"), vec![make_hunk(0, 0, &["-old", "+new"], None)]);
        assert_eq!(format_unified_diff(&diff), "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n");
    }

    #[test]
    fn golden_shape_matches_git() {
        let diff = diff_of(
            FileHeader::new("a/src/lib.rs", "b/src/lib.rs"),
            vec![make_hunk(
                3,
                3,
                &[" ctx", "-removed", "+added", "+also", " tail"],
                Some("fn main() {"),
            )],
        );
        assert_eq!(
            format_unified_diff(&diff),
            concat!(
                "--- a/src/lib.rs\n",
                "+++ b/src/lib.rs\n",
                "@@ -4,3 +4,4 @@ fn main() {\n",
                " ctx\n",
                "-removed\n",
                "+added\n",
                "+also\n",
                " tail\n",
            )
        );
    }

    #[test]
    fn golden_shape_for_a_new_file() {
        let diff = diff_of(
            FileHeader::new("/dev/null", "b/new.txt"),
            vec![make_hunk(0, 0, &["+one", "+two"], None)],
        );
        assert_eq!(
            format_unified_diff(&diff),
            "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n"
        );
    }

    #[test]
    fn golden_shape_for_mode_lines() {
        let diff = diff_of(
            FileHeader {
                old_path: "a/s.sh".to_owned(),
                new_path: "b/s.sh".to_owned(),
                old_mode: Some("100644".to_owned()),
                new_mode: Some("100755".to_owned()),
            },
            Vec::new(),
        );
        assert_eq!(
            format_unified_diff(&diff),
            "old mode 100644\nnew mode 100755\n--- a/s.sh\n+++ b/s.sh\n"
        );
    }

    #[test]
    fn golden_shape_for_both_no_newline_markers() {
        let diff = UnifiedDiff {
            header: FileHeader::new("a/f", "b/f"),
            hunks: vec![make_hunk(0, 0, &[" keep", "-old", "+new"], None)],
            no_newline_at_eof_old: true,
            no_newline_at_eof_new: true,
        };
        assert_eq!(
            format_unified_diff(&diff),
            concat!(
                "--- a/f\n",
                "+++ b/f\n",
                "@@ -1,2 +1,2 @@\n",
                " keep\n",
                "-old\n",
                "\\ No newline at end of file\n",
                "+new\n",
                "\\ No newline at end of file\n",
            )
        );
    }

    #[test]
    fn a_marker_after_a_context_line_is_printed_once() {
        let diff = UnifiedDiff {
            header: FileHeader::new("a/f", "b/f"),
            hunks: vec![make_hunk(0, 0, &["-a", "+b", " tail"], None)],
            no_newline_at_eof_old: true,
            no_newline_at_eof_new: true,
        };
        let text = format_unified_diff(&diff);
        assert_eq!(text.matches(NO_NEWLINE_MARKER).count(), 1, "{text}");
        assert!(text.ends_with(" tail\n\\ No newline at end of file\n"), "{text}");
    }

    #[test]
    fn a_marker_only_ever_attaches_to_the_final_hunk() {
        let diff = UnifiedDiff {
            header: FileHeader::new("a/f", "b/f"),
            hunks: vec![
                make_hunk(0, 0, &["-a", "+A"], None),
                make_hunk(20, 20, &["-z", "+Z"], None),
            ],
            no_newline_at_eof_old: true,
            no_newline_at_eof_new: true,
        };
        let text = format_unified_diff(&diff);
        assert_eq!(text.matches(NO_NEWLINE_MARKER).count(), 2, "{text}");
        let first_hunk_end = text.find("@@ -21").expect("second header");
        assert!(!text[..first_hunk_end].contains(NO_NEWLINE_MARKER), "{text}");
    }

    #[test]
    fn parses_a_hand_written_git_patch() {
        let text = concat!(
            "diff --git a/src/main.rs b/src/main.rs\n",
            "index 83db48f..bf269f4 100644\n",
            "--- a/src/main.rs\n",
            "+++ b/src/main.rs\n",
            "@@ -1,4 +1,4 @@ fn main() {\n",
            " use std::io;\n",
            "-let x = 1;\n",
            "+let x = 2;\n",
            " println!();\n",
            " }\n",
        );
        let diff = parse_unified_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(diff.header.old_path, "a/src/main.rs");
        assert_eq!(diff.header.new_path, "b/src/main.rs");
        assert_eq!(diff.hunks.len(), 1);
        assert_eq!(diff.hunks[0].section_heading.as_deref(), Some("fn main() {"));
        assert_eq!(diff.hunks[0].old_lines, LineSpan::new(0, 4));
        assert_eq!(diff.hunks[0].new_lines, LineSpan::new(0, 4));
        diff.hunks[0].validate().expect("invariant");
    }

    #[test]
    fn parses_a_patch_without_a_trailing_newline() {
        let text = "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b";
        let diff = parse_unified_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(diff.hunks[0].lines.len(), 2);
        // The canonical form always terminates its last line.
        assert_eq!(format_unified_diff(&diff), format!("{text}\n"));
    }

    #[test]
    fn a_heading_keeps_its_internal_spacing() {
        let text = "--- a/f\n+++ b/f\n@@ -1 +1 @@   spaced  \n-a\n+b\n";
        let diff = parse_unified_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(diff.hunks[0].section_heading.as_deref(), Some("  spaced  "));
        assert_eq!(format_unified_diff(&diff), text);
    }

    #[test]
    fn round_trips_a_real_diff_produced_by_the_differ() {
        let old_text = vec![
            "fn main() {".to_owned(),
            "    let a = 1;".to_owned(),
            "    let b = 2;".to_owned(),
            "    println!(\"{a} {b}\");".to_owned(),
            "}".to_owned(),
            "".to_owned(),
            "fn helper() {".to_owned(),
            "    // 日本語のコメント".to_owned(),
            "    todo!();".to_owned(),
            "}".to_owned(),
        ];
        let mut new_text = old_text.clone();
        new_text[2] = "    let b = 20;".to_owned();
        new_text[8] = "    unimplemented!();".to_owned();

        let old: Vec<&str> = old_text.iter().map(String::as_str).collect();
        let new: Vec<&str> = new_text.iter().map(String::as_str).collect();
        let (ops, _) = diff_lines(&old, &new, &TextLimits::DEFAULT).expect("diff");
        let hunks = group_hunks(&ops, &old, &new, &DiffOptions::DEFAULT, &TextLimits::DEFAULT)
            .expect("group");
        let diff = diff_of(FileHeader::new("a/main.rs", "b/main.rs"), hunks);

        let text = format_unified_diff(&diff);
        assert_eq!(parse_unified_diff(&text, &TextLimits::DEFAULT).expect("parse"), diff);
        // Five unchanged lines separate the two changes, which is inside the
        // default 2 * 3 merge window, so the differ's script becomes one hunk
        // covering the whole file.
        assert_eq!(diff.hunks.len(), 1);
        assert!(text.contains("@@ -1,10 +1,10 @@"), "{text}");
        assert!(text.contains("+    let b = 20;"), "{text}");
        assert!(text.contains("-    todo!();"), "{text}");
        assert!(text.contains(" // 日本語のコメント"), "{text}");
    }

    #[test]
    fn multi_file_keeps_every_file() {
        let diffs = table();
        let text: String = diffs.iter().map(format_unified_diff).collect();
        let parsed = parse_multi_file_diff(&text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(parsed.len(), diffs.len());
        assert_eq!(parsed, diffs);
        let again: String = parsed.iter().map(format_unified_diff).collect();
        assert_eq!(again, text);
    }

    #[test]
    fn multi_file_splits_on_diff_git_lines() {
        let text = concat!(
            "diff --git a/one.txt b/one.txt\n",
            "--- a/one.txt\n",
            "+++ b/one.txt\n",
            "@@ -1 +1 @@\n",
            "-1\n",
            "+one\n",
            "diff --git a/two.txt b/two.txt\n",
            "--- a/two.txt\n",
            "+++ b/two.txt\n",
            "@@ -1 +1 @@\n",
            "-2\n",
            "+two\n",
        );
        let parsed = parse_multi_file_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].header.old_path, "a/one.txt");
        assert_eq!(parsed[1].header.old_path, "a/two.txt");
    }

    #[test]
    fn multi_file_does_not_split_inside_a_hunk_body() {
        // The deleted line's content is `-- header`, so the body line reads
        // `--- header` — indistinguishable from a file header to a text split.
        let text = concat!(
            "--- a/one.sql\n",
            "+++ b/one.sql\n",
            "@@ -1,2 +1,1 @@\n",
            " SELECT 1;\n",
            "--- header\n",
            "--- a/two.sql\n",
            "+++ b/two.sql\n",
            "@@ -1 +1 @@\n",
            "-2\n",
            "+two\n",
        );
        let parsed = parse_multi_file_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(parsed.len(), 2, "the tricky body line must not start a file");
        assert_eq!(parsed[0].hunks[0].lines[1].text, "-- header");
        assert_eq!(parsed[1].header.old_path, "a/two.sql");
    }

    #[test]
    fn multi_file_tolerates_blank_lines_between_files() {
        let text = concat!(
            "--- a/one\n+++ b/one\n@@ -1 +1 @@\n-1\n+one\n",
            "\n",
            "--- a/two\n+++ b/two\n@@ -1 +1 @@\n-2\n+two\n",
            "\n",
        );
        let parsed = parse_multi_file_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(parsed.len(), 2);
    }

    #[test]
    fn multi_file_on_empty_input_yields_nothing() {
        assert!(parse_multi_file_diff("", &TextLimits::DEFAULT).expect("parse").is_empty());
    }

    // -- refusals -----------------------------------------------------------

    fn refuse(text: &str) -> TextError {
        parse_unified_diff(text, &TextLimits::DEFAULT).expect_err("expected a refusal")
    }

    #[test]
    fn rejects_a_body_shorter_than_the_header_claims() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(3), "{}", error.detail);
        assert!(error.detail.contains("line 3"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_body_longer_than_the_header_claims() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n c\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(6), "{}", error.detail);
    }

    #[test]
    fn rejects_a_second_hunk_starting_before_the_body_is_complete() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n@@ -9 +9 @@\n-x\n+y\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(3));
        assert!(error.detail.contains("line 5"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_line_with_no_prefix_character() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\nnaked\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(5));
        assert!(error.detail.contains("starts with"), "{}", error.detail);
    }

    #[test]
    fn rejects_an_empty_line_inside_a_hunk_body() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(5));
        assert!(error.detail.contains("single space"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_hunk_that_starts_before_the_previous_one_ends() {
        let error = refuse(concat!(
            "--- a/f\n+++ b/f\n",
            "@@ -10,2 +10,2 @@\n a\n b\n",
            "@@ -5,1 +5,1 @@\n c\n",
        ));
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(6));
        assert!(error.detail.contains("previous hunk ends"), "{}", error.detail);
    }

    #[test]
    fn allows_hunks_that_merely_touch() {
        let text = "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n b\n@@ -3 +3 @@\n c\n";
        let diff = parse_unified_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(diff.hunks.len(), 2);
    }

    #[test]
    fn rejects_a_count_that_overflows() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -99999999999999999999,1 +1 @@\n-a\n+b\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(3));
        assert!(error.detail.contains("overflow"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_span_that_overflows_when_the_count_is_added() {
        let start = usize::MAX;
        let text = format!("--- a/f\n+++ b/f\n@@ -{start},4 +1 @@\n-a\n-b\n-c\n-d\n+e\n");
        let error = refuse(&text);
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert!(error.detail.contains("overflow"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_nonzero_count_starting_at_line_zero() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -0,2 +1,2 @@\n-a\n-b\n+c\n+d\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(3));
        assert!(error.detail.contains("1-based"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_truncated_final_hunk() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1,4 +1,4 @@\n a\n b\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(3));
        assert!(error.detail.contains("end of input"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_missing_plus_plus_plus_header() {
        let error = refuse("--- a/f\n@@ -1 +1 @@\n-a\n+b\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(2));
        assert!(error.detail.contains("`+++ `"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_patch_with_no_file_header() {
        let error = refuse("just some prose\nand more of it\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert!(error.detail.contains("`--- `"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_hunk_before_the_file_header() {
        let error = refuse("@@ -1 +1 @@\n-a\n+b\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(1));
    }

    #[test]
    fn rejects_a_malformed_hunk_header() {
        for bad in ["@@ 1 +1 @@", "@@ -x +1 @@", "@@ -1 1 @@", "@@ -1 +1 @", "@@ -1,+1 @@"] {
            let text = format!("--- a/f\n+++ b/f\n{bad}\n-a\n+b\n");
            let error = refuse(&text);
            assert_eq!(error.code, TextErrorCode::MalformedDiff, "{bad}");
            assert_eq!(error.line, Some(3), "{bad}");
        }
    }

    #[test]
    fn rejects_text_after_the_closing_at_signs_without_a_space() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1 +1 @@x\n-a\n+b\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(3));
    }

    #[test]
    fn rejects_an_unrecognized_backslash_line() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n\\ Something else\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(6));
    }

    #[test]
    fn rejects_a_marker_that_does_not_follow_a_final_line() {
        // The marker follows the context line, but an inserted line comes after
        // it on the new side, so it cannot mean "the new file ends here" — and
        // the old side's final line is the deleted one below it.
        let text = concat!(
            "--- a/f\n+++ b/f\n",
            "@@ -1,2 +1,2 @@\n",
            " keep\n",
            "\\ No newline at end of file\n",
            "-old\n",
            "+new\n",
        );
        let error = refuse(text);
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(5));
        assert!(error.detail.contains("final line"), "{}", error.detail);
    }

    #[test]
    fn rejects_a_marker_in_a_non_final_hunk() {
        let text = concat!(
            "--- a/f\n+++ b/f\n",
            "@@ -1 +1 @@\n-a\n+A\n",
            "\\ No newline at end of file\n",
            "@@ -20 +20 @@\n-z\n+Z\n",
        );
        let error = refuse(text);
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(6));
    }

    #[test]
    fn rejects_trailing_content_after_a_single_file_diff() {
        let text = "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/g b/g\n";
        let error = refuse(text);
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(6));
        assert!(error.detail.contains("trailing content"), "{}", error.detail);
    }

    #[test]
    fn rejects_more_hunks_than_the_limit_allows() {
        let mut text = String::from("--- a/f\n+++ b/f\n");
        for index in 0..(TextLimits::TINY.max_hunks + 1) {
            let line = index * 10 + 1;
            let _ = write!(text, "@@ -{line} +{line} @@\n-a\n+b\n");
        }
        let error = parse_unified_diff(&text, &TextLimits::TINY).expect_err("over the hunk limit");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);

        // One fewer fits.
        let mut ok = String::from("--- a/f\n+++ b/f\n");
        for index in 0..TextLimits::TINY.max_hunks {
            let line = index * 10 + 1;
            let _ = write!(ok, "@@ -{line} +{line} @@\n-a\n+b\n");
        }
        let diff = parse_unified_diff(&ok, &TextLimits::TINY).expect("at the limit");
        assert_eq!(diff.hunks.len(), TextLimits::TINY.max_hunks);
    }

    #[test]
    fn rejects_a_document_over_the_byte_limit() {
        let text = "x".repeat(TextLimits::TINY.max_document_bytes + 1);
        let error = parse_unified_diff(&text, &TextLimits::TINY).expect_err("over the byte limit");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn rejects_a_document_over_the_line_limit() {
        let text = "\n".repeat(TextLimits::TINY.max_lines + 2);
        let error = parse_unified_diff(&text, &TextLimits::TINY).expect_err("over the line limit");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn rejects_a_crlf_terminated_hunk_header() {
        let error = refuse("--- a/f\n+++ b/f\n@@ -1 +1 @@\r\n-a\n+b\n");
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(3));
    }

    #[test]
    fn adversarial_a_body_of_only_markers_is_refused() {
        let error = refuse(concat!(
            "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n",
            "\\ No newline at end of file\n",
        ));
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert_eq!(error.line, Some(4));
        assert!(error.detail.contains("before the first line"), "{}", error.detail);
    }

    #[test]
    fn adversarial_a_very_long_line_is_summarized_in_the_error() {
        let long = "z".repeat(50_000);
        let error = refuse(&format!("--- a/f\n+++ b/f\n@@ -1 +1 @@\n{long}\n"));
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
        assert!(error.detail.len() < 200, "diagnostic must stay small");
    }

    #[test]
    fn adversarial_deeply_nested_at_signs_do_not_confuse_the_header() {
        let text = "--- a/f\n+++ b/f\n@@ -1 +1 @@ @@ -9 +9 @@\n-a\n+b\n";
        let diff = parse_unified_diff(text, &TextLimits::DEFAULT).expect("parse");
        assert_eq!(diff.hunks.len(), 1);
        assert_eq!(diff.hunks[0].section_heading.as_deref(), Some("@@ -9 +9 @@"));
        assert_eq!(format_unified_diff(&diff), text);
    }

    #[test]
    fn unified_diff_serializes_with_camel_case_fields() {
        let diff = UnifiedDiff {
            header: FileHeader::new("a/f", "b/f"),
            hunks: vec![make_hunk(0, 0, &["-a", "+b"], None)],
            no_newline_at_eof_old: true,
            no_newline_at_eof_new: false,
        };
        let json = serde_json::to_string(&diff).expect("serialize");
        assert!(json.contains("\"oldPath\""), "{json}");
        assert!(json.contains("\"newPath\""), "{json}");
        assert!(json.contains("\"noNewlineAtEofOld\""), "{json}");
        assert!(json.contains("\"noNewlineAtEofNew\""), "{json}");
        let back: UnifiedDiff = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, diff);
    }
}

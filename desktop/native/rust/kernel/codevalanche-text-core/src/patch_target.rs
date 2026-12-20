//! Resolving which region of a file an agent's `oldString` actually addresses.
//!
//! This is the Rust owner of the mechanism that `lib/codevalanche/workspace/patchRecovery.ts`
//! ships today, and it is a deliberate PORT rather than a redesign. The
//! difference matters: [`crate::replace`] and
//! [`codevalanche_workspace_kernel::relocate`] both resolve anchors, and neither
//! resolves them the way the shipped patch engine does. `replace` has no
//! CRLF-recovery rung and no refusal for a match that begins inside a line's
//! indentation; `relocate` has a similarity rung the patch engine does not have
//! and lacks the CRLF rung as well. Adopting either would have changed which
//! edits the product accepts, which is a product change wearing a refactor's
//! clothes.
//!
//! ## The ladder, in the incumbent's order
//!
//! 1. **Exact.** A unique byte-for-byte occurrence.
//! 2. **Line endings.** The agent wrote LF into a CRLF file (or the reverse).
//!    Both sides are normalised to LF, the match is found there, and the offsets
//!    are mapped back to the raw bytes.
//! 3. **Indentation.** The agent reproduced a multi-line block at a different
//!    nesting level. The block's common leading whitespace is stripped from both
//!    sides, whole lines are compared, and the replacement is re-based onto the
//!    indentation the file actually uses.
//!
//! The first rung that produces exactly one answer wins. A rung that finds more
//! than one answer ends the search with [`PatchTargetResolution::MultiMatch`]
//! rather than descending — descending would let a looser rung silently pick
//! between two perfectly good exact homes.
//!
//! ## Why both coordinate systems are published
//!
//! The caller splices with `String.prototype.slice`, which indexes UTF-16 code
//! units, while everything in this crate indexes UTF-8 bytes. A resolver that
//! returned only bytes would corrupt every file containing a non-ASCII
//! character before the match — silently, because the splice would still
//! produce a plausible-looking string. So
//! [`ResolvedPatchTarget`] carries `utf16Start`/`utf16End` next to
//! `start`/`end`, and the TypeScript side uses the UTF-16 pair. The bytes are
//! kept because a future Rust-side applier needs them and because a differential
//! that can compare only one unit cannot prove the other is right.
//!
//! ## Limits
//!
//! The indentation rung is the only unbounded-looking one: it compares a sliding
//! window across the document. The incumbent's four caps are reproduced exactly
//! — document length, needle lengths, block line count, and candidate window
//! count — and they are measured in UTF-16 code units, as the incumbent measures
//! them, so a document that one accepts is a document the other accepts.

use serde::{Deserialize, Serialize};

/// Longest document, in UTF-16 code units, the indentation rung will consider.
const MAX_INDENTATION_RECOVERY_CONTENT_LENGTH: usize = 1_048_576;
/// Longest `oldString`, in UTF-16 code units, the indentation rung will consider.
const MAX_INDENTATION_RECOVERY_OLD_STRING_LENGTH: usize = 65_536;
/// Longest `newString`, in UTF-16 code units, the indentation rung will consider.
const MAX_INDENTATION_RECOVERY_NEW_STRING_LENGTH: usize = 65_536;
/// Most lines an indentation-recovered block may span.
const MAX_INDENTATION_RECOVERY_LINE_COUNT: usize = 256;
/// Most sliding windows the indentation rung will examine.
const MAX_INDENTATION_RECOVERY_CANDIDATE_WINDOWS: usize = 4_096;

/// Which rung of the ladder produced the answer.
///
/// Carried on the result rather than inferred, because "the edit landed after we
/// re-indented it" is something the receipt has to be able to say.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchMatchKind {
    Exact,
    LineEndings,
    Indentation,
}

impl PatchMatchKind {
    /// The wire spelling, identical to the TypeScript `matchKind` vocabulary.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::LineEndings => "line_endings",
            Self::Indentation => "indentation",
        }
    }
}

/// Where the resolved span sits, in the product receipt's own vocabulary.
///
/// ## Why the kernel computes this
///
/// The patch receipt is sha256-sealed over exactly these four numbers, and
/// until this field existed they were produced by a SECOND walk of the same
/// document in TypeScript. Two walks of one document, one of which had to agree
/// with the other, is a mechanism with a seam down the middle — and it is the
/// seam an adversary uses: let the kernel answer, throw the reply away, and
/// re-derive the span locally. Nothing downstream could tell.
///
/// Now it can. The span is part of the reply, so a receipt cannot be produced
/// without one, and a reply that was discarded cannot produce a receipt at all.
///
/// ## The conventions are the incumbent's, exactly
///
/// * A line begins after a LINE FEED and after nothing else. A lone carriage
///   return does NOT start a line, because the incumbent compared `=== "\n"`.
/// * A column advances once per UTF-16 CODE UNIT, so an astral character costs
///   two, because the incumbent walked JavaScript string indices.
/// * Both are 1-based, and the END point is the span's LAST code unit —
///   `max(start, end - 1)` — not one past it.
///
/// Any of those spelled differently moves the receipt digest, which is a
/// product-visible change wearing a refactor's clothes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
// NOT redundant with the attribute on the struct below. `rename_all` renames
// the fields of the item it is written on and nothing nested inside it. Six
// enums in this repository have already shipped `start_line` on the wire while
// the reader looked for `startLine` — which arrives as `undefined`, not as an
// error, and is therefore invisible until something downstream is wrong.
#[serde(rename_all = "camelCase")]
pub struct PatchTargetCandidateSpan {
    /// 1-based line of the span's first UTF-16 code unit.
    pub start_line: usize,
    /// 1-based UTF-16 column of the span's first code unit.
    pub start_column: usize,
    /// 1-based line of the span's LAST code unit.
    pub end_line: usize,
    /// 1-based UTF-16 column of the span's LAST code unit.
    pub end_column: usize,
}

/// A region of the document, addressed in both coordinate systems, plus the
/// text that should replace it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPatchTarget {
    /// Start offset in UTF-8 bytes.
    pub start: usize,
    /// End offset in UTF-8 bytes.
    pub end: usize,
    /// Start offset in UTF-16 code units — the unit a JavaScript splice uses.
    pub utf16_start: usize,
    /// End offset in UTF-16 code units.
    pub utf16_end: usize,
    /// Exactly the bytes the span covers today. The caller re-finds this string
    /// before applying, so a second edit in the same batch cannot move the
    /// target out from under the first.
    pub matched_source: String,
    /// What to put there, with line endings and indentation already adjusted to
    /// the document.
    pub replacement: String,
    pub match_kind: PatchMatchKind,
    /// Line and column of the span, for the product's sealed patch receipt.
    pub candidate: PatchTargetCandidateSpan,
}

/// The three answers a resolution can have. There is no fourth, and in
/// particular there is no "here is my best guess".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PatchTargetResolution {
    Resolved(ResolvedPatchTarget),
    NoMatch,
    MultiMatch,
}

/// The line-ending convention a string uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineEndingStyle {
    None,
    Lf,
    Crlf,
    Mixed,
    LoneCr,
}

/// Runs the full ladder: exact, then line endings, then indentation.
pub fn resolve_patch_target(
    current_content: &str,
    old_string: &str,
    new_string: &str,
) -> PatchTargetResolution {
    let exact = resolve_exact_patch_target(current_content, old_string, new_string);
    if !matches!(exact, PatchTargetResolution::NoMatch) {
        return exact;
    }

    let line_endings = resolve_line_ending_patch_target(current_content, old_string, new_string);
    if !matches!(line_endings, PatchTargetResolution::NoMatch) {
        return line_endings;
    }

    resolve_indentation_patch_target(current_content, old_string, new_string)
}

/// Rung one on its own.
///
/// Exposed because the patch engine re-resolves each already-planned edit
/// against the partially-edited document immediately before splicing it, and
/// that re-resolution must be exact: a batch whose second edit lands via
/// indentation recovery, against text the first edit just wrote, is a batch
/// nobody reviewed.
pub fn resolve_exact_patch_target(
    current_content: &str,
    old_string: &str,
    new_string: &str,
) -> PatchTargetResolution {
    let occurrence = match find_unique_occurrence(current_content, old_string) {
        Occurrence::Resolved { start, end } => (start, end),
        Occurrence::NoMatch => return PatchTargetResolution::NoMatch,
        Occurrence::MultiMatch => return PatchTargetResolution::MultiMatch,
    };
    let (start, end) = occurrence;
    if starts_inside_indentation(current_content, start, old_string) {
        return PatchTargetResolution::NoMatch;
    }

    let content_style = detect_line_ending_style(current_content);
    let replacement_style = detect_line_ending_style(new_string);
    if matches!(replacement_style, LineEndingStyle::Mixed | LineEndingStyle::LoneCr) {
        return PatchTargetResolution::NoMatch;
    }
    let normalized_replacement = normalize_crlf_to_lf(new_string);
    let replacement = match (content_style, replacement_style) {
        (LineEndingStyle::Crlf, style) if style != LineEndingStyle::None => {
            normalized_replacement.replace('\n', "\r\n")
        }
        (LineEndingStyle::Lf, style) if style != LineEndingStyle::None => normalized_replacement,
        _ => new_string.to_owned(),
    };

    PatchTargetResolution::Resolved(build_resolved(
        current_content,
        start,
        end,
        replacement,
        PatchMatchKind::Exact,
    ))
}

/// Rung two: the agent's line endings disagree with the file's.
fn resolve_line_ending_patch_target(
    current_content: &str,
    old_string: &str,
    new_string: &str,
) -> PatchTargetResolution {
    let content_style = detect_line_ending_style(current_content);
    let old_string_style = detect_line_ending_style(old_string);
    let new_string_style = detect_line_ending_style(new_string);
    let unusable = |style: LineEndingStyle| {
        matches!(style, LineEndingStyle::None | LineEndingStyle::Mixed | LineEndingStyle::LoneCr)
    };
    if unusable(content_style)
        || unusable(old_string_style)
        || new_string_style == LineEndingStyle::LoneCr
    {
        return PatchTargetResolution::NoMatch;
    }

    let normalized_content = normalize_crlf_to_lf(current_content);
    let normalized_old_string = normalize_crlf_to_lf(old_string);
    let (normalized_start, normalized_end) =
        match find_unique_occurrence(&normalized_content, &normalized_old_string) {
            Occurrence::Resolved { start, end } => (start, end),
            Occurrence::NoMatch => return PatchTargetResolution::NoMatch,
            Occurrence::MultiMatch => return PatchTargetResolution::MultiMatch,
        };

    let start = map_normalized_offset_to_raw(current_content, normalized_start);
    let end = map_normalized_offset_to_raw(current_content, normalized_end);
    if starts_inside_indentation(current_content, start, old_string) {
        return PatchTargetResolution::NoMatch;
    }
    let matched_source = &current_content[start..end];
    if detect_line_ending_style(matched_source) != content_style {
        return PatchTargetResolution::NoMatch;
    }

    let normalized_replacement = normalize_crlf_to_lf(new_string);
    let replacement = if content_style == LineEndingStyle::Crlf {
        normalized_replacement.replace('\n', "\r\n")
    } else {
        normalized_replacement
    };

    PatchTargetResolution::Resolved(build_resolved(
        current_content,
        start,
        end,
        replacement,
        PatchMatchKind::LineEndings,
    ))
}

/// Rung three: the agent reproduced the block at a different nesting level.
fn resolve_indentation_patch_target(
    current_content: &str,
    old_string: &str,
    new_string: &str,
) -> PatchTargetResolution {
    if utf16_len(current_content) > MAX_INDENTATION_RECOVERY_CONTENT_LENGTH
        || utf16_len(old_string) > MAX_INDENTATION_RECOVERY_OLD_STRING_LENGTH
        || utf16_len(new_string) > MAX_INDENTATION_RECOVERY_NEW_STRING_LENGTH
    {
        return PatchTargetResolution::NoMatch;
    }

    let content_style = detect_line_ending_style(current_content);
    let old_string_style = detect_line_ending_style(old_string);
    let new_string_style = detect_line_ending_style(new_string);
    let lf_or_crlf =
        |style: LineEndingStyle| matches!(style, LineEndingStyle::Lf | LineEndingStyle::Crlf);
    if !lf_or_crlf(content_style)
        || !lf_or_crlf(old_string_style)
        || !(new_string_style == LineEndingStyle::None || lf_or_crlf(new_string_style))
    {
        return PatchTargetResolution::NoMatch;
    }

    let normalized_content = normalize_crlf_to_lf(current_content);
    let normalized_old_string = normalize_crlf_to_lf(old_string);
    if normalized_old_string.starts_with('\n') || normalized_old_string.ends_with('\n') {
        return PatchTargetResolution::NoMatch;
    }

    let content_lines = split_normalized_lines(&normalized_content);
    let old_lines: Vec<&str> = normalized_old_string.split('\n').collect();
    if old_lines.len() < 2 || old_lines.len() > MAX_INDENTATION_RECOVERY_LINE_COUNT {
        return PatchTargetResolution::NoMatch;
    }

    // Saturating rather than wrapping: an old block longer than the document is
    // zero windows, not a colossal one.
    let candidate_window_count = (content_lines.len() + 1).saturating_sub(old_lines.len());
    if candidate_window_count == 0
        || candidate_window_count > MAX_INDENTATION_RECOVERY_CANDIDATE_WINDOWS
    {
        return PatchTargetResolution::NoMatch;
    }

    let Some(old_block) = normalize_indentation_block(&old_lines) else {
        return PatchTargetResolution::NoMatch;
    };
    let normalized_new_string = normalize_crlf_to_lf(new_string);
    // Proved before the scan: a replacement that cannot be re-based onto the
    // anchor's own prefix cannot be re-based onto anything, and finding that out
    // after choosing a candidate would report `no_match` for a block that was
    // located perfectly well.
    if rebase_indentation(&normalized_new_string, &old_block.prefix, "").is_none() {
        return PatchTargetResolution::NoMatch;
    }

    let mut candidate: Option<(usize, usize, String)> = None;
    for index in 0..candidate_window_count {
        let window = &content_lines[index..index + old_lines.len()];
        let window_texts: Vec<&str> = window.iter().map(|line| line.text).collect();
        let Some(target_block) = normalize_indentation_block(&window_texts) else {
            continue;
        };
        if target_block.prefix == old_block.prefix || target_block.body != old_block.body {
            continue;
        }
        if candidate.is_some() {
            return PatchTargetResolution::MultiMatch;
        }
        candidate = Some((window[0].start, window[window.len() - 1].end, target_block.prefix));
    }

    let Some((normalized_start, normalized_end, target_prefix)) = candidate else {
        return PatchTargetResolution::NoMatch;
    };

    let Some(normalized_replacement) =
        rebase_indentation(&normalized_new_string, &old_block.prefix, &target_prefix)
    else {
        return PatchTargetResolution::NoMatch;
    };

    let start = map_normalized_offset_to_raw(current_content, normalized_start);
    let end = map_normalized_offset_to_raw(current_content, normalized_end);
    let replacement = if content_style == LineEndingStyle::Crlf {
        normalized_replacement.replace('\n', "\r\n")
    } else {
        normalized_replacement
    };

    PatchTargetResolution::Resolved(build_resolved(
        current_content,
        start,
        end,
        replacement,
        PatchMatchKind::Indentation,
    ))
}

// ---------------------------------------------------------------------------
// Mechanism
// ---------------------------------------------------------------------------

fn build_resolved(
    content: &str,
    start: usize,
    end: usize,
    replacement: String,
    match_kind: PatchMatchKind,
) -> ResolvedPatchTarget {
    let utf16_start = utf16_len(&content[..start]);
    let utf16_end = utf16_start + utf16_len(&content[start..end]);
    ResolvedPatchTarget {
        start,
        end,
        utf16_start,
        utf16_end,
        matched_source: content[start..end].to_owned(),
        replacement,
        match_kind,
        candidate: candidate_span(content, utf16_start, utf16_end),
    }
}

/// The 1-based line and column of the span's FIRST and LAST UTF-16 code units.
///
/// One walk for both points, and the walk is over UTF-16 code units rather than
/// characters on purpose. `end - 1` lands in the MIDDLE of a surrogate pair
/// whenever a match ends on an astral character, and the incumbent — indexing a
/// JavaScript string — reports the column one unit into that pair. A char-wise
/// walk would report it two, and the receipt digest would move for every such
/// document.
fn candidate_span(content: &str, utf16_start: usize, utf16_end: usize) -> PatchTargetCandidateSpan {
    const LINE_FEED: u16 = b'\n' as u16;
    let last_unit = utf16_start.max(utf16_end.saturating_sub(1));
    let mut line = 1usize;
    let mut column = 1usize;
    let mut start_point: Option<(usize, usize)> = None;
    let mut end_point: Option<(usize, usize)> = None;
    for (index, unit) in content.encode_utf16().enumerate() {
        if index == utf16_start {
            start_point = Some((line, column));
        }
        if index == last_unit {
            end_point = Some((line, column));
            break;
        }
        if unit == LINE_FEED {
            line += 1;
            column = 1;
        } else {
            column += 1;
        }
    }
    // An offset at or past the end of the document reports the document's end,
    // which is what the incumbent's `Math.min(offset, value.length)` clamp does.
    let clamped = (line, column);
    let (start_line, start_column) = start_point.unwrap_or(clamped);
    let (end_line, end_column) = end_point.unwrap_or(clamped);
    PatchTargetCandidateSpan { start_line, start_column, end_line, end_column }
}

enum Occurrence {
    Resolved { start: usize, end: usize },
    NoMatch,
    MultiMatch,
}

/// The needle's one and only home, or a refusal naming which way it failed.
///
/// The second search starts one byte past the first hit rather than past the
/// whole match, so overlapping occurrences count as two. `"aa"` in `"aaaa"` is
/// ambiguous, and an implementation that stepped by the match length would call
/// it unique and edit the wrong half.
fn find_unique_occurrence(content: &str, needle: &str) -> Occurrence {
    if needle.is_empty() {
        return Occurrence::NoMatch;
    }
    let Some(first_start) = content.find(needle) else {
        return Occurrence::NoMatch;
    };
    let mut next = first_start + 1;
    while next < content.len() && !content.is_char_boundary(next) {
        next += 1;
    }
    if next <= content.len() && content[next..].contains(needle) {
        return Occurrence::MultiMatch;
    }
    Occurrence::Resolved { start: first_start, end: first_start + needle.len() }
}

/// True when a whitespace-leading needle matched partway through a line's own
/// indentation.
///
/// The case this refuses: the file has `······alpha()` and the agent asked to
/// replace `··alpha()`. That matches — four columns in — and splicing there
/// leaves the first four spaces stranded in front of the replacement. The agent
/// meant the line, not a suffix of its indentation, so the honest answer is that
/// the anchor was not found.
fn starts_inside_indentation(content: &str, match_start: usize, needle: &str) -> bool {
    if !needle.starts_with(' ') && !needle.starts_with('\t') {
        return false;
    }
    if match_start == 0 {
        return false;
    }
    let line_start = content[..match_start].rfind('\n').map_or(0, |index| index + 1);
    if line_start >= match_start {
        return false;
    }
    let prefix = &content[line_start..match_start];
    prefix.chars().all(|character| character == ' ' || character == '\t')
}

fn detect_line_ending_style(value: &str) -> LineEndingStyle {
    let bytes = value.as_bytes();
    let mut has_crlf = false;
    let mut has_bare_lf = false;
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'\r' => {
                if bytes.get(index + 1) == Some(&b'\n') {
                    has_crlf = true;
                    index += 2;
                    continue;
                }
                // A carriage return with no newline after it. Classic Mac line
                // endings are not a convention this kernel will guess at, and a
                // stray CR inside a line is worse: either way the answer is that
                // this string has no usable convention.
                return LineEndingStyle::LoneCr;
            }
            b'\n' => has_bare_lf = true,
            _ => {}
        }
        index += 1;
    }
    match (has_crlf, has_bare_lf) {
        (true, true) => LineEndingStyle::Mixed,
        (true, false) => LineEndingStyle::Crlf,
        (false, true) => LineEndingStyle::Lf,
        (false, false) => LineEndingStyle::None,
    }
}

fn normalize_crlf_to_lf(value: &str) -> String {
    value.replace("\r\n", "\n")
}

/// A normalised offset, translated back to the raw document it came from.
///
/// Both strings differ only by CRLF pairs collapsing to LF, and every byte
/// involved is ASCII, so walking them in lockstep is exact and can never land
/// inside a multi-byte character.
fn map_normalized_offset_to_raw(raw: &str, normalized_offset: usize) -> usize {
    let bytes = raw.as_bytes();
    let mut raw_offset = 0;
    let mut current = 0;
    while current < normalized_offset && raw_offset < bytes.len() {
        if bytes[raw_offset] == b'\r' && bytes.get(raw_offset + 1) == Some(&b'\n') {
            raw_offset += 2;
        } else {
            raw_offset += 1;
        }
        current += 1;
    }
    raw_offset
}

struct NormalizedLine<'a> {
    text: &'a str,
    start: usize,
    end: usize,
}

/// Splits on LF, keeping each line's own offsets.
///
/// A trailing newline produces a final empty line, which is what makes the
/// window arithmetic line up with the incumbent's: `"a\n"` is two lines, not
/// one.
fn split_normalized_lines(value: &str) -> Vec<NormalizedLine<'_>> {
    let mut lines = Vec::new();
    let mut start = 0;
    loop {
        match value[start..].find('\n') {
            Some(relative) => {
                let end = start + relative;
                lines.push(NormalizedLine { text: &value[start..end], start, end });
                start = end + 1;
            }
            None => {
                lines.push(NormalizedLine { text: &value[start..], start, end: value.len() });
                break;
            }
        }
    }
    lines
}

struct IndentationBlock {
    prefix: String,
    body: Vec<String>,
}

/// Strips the block's shared leading whitespace, so two copies at different
/// nesting levels compare equal.
///
/// Blank lines are excluded from the prefix computation and kept verbatim in the
/// body: a blank line inside an indented block is usually genuinely empty, and
/// letting it drag the common prefix to nothing would defeat the whole rung.
/// Returns `None` when every line is blank, because a block with no content has
/// no indentation to speak of and would match anywhere.
fn normalize_indentation_block(lines: &[&str]) -> Option<IndentationBlock> {
    let is_blank = |line: &str| line.chars().all(|c| c == ' ' || c == '\t');
    let mut non_blank = lines.iter().filter(|line| !is_blank(line));
    let first = non_blank.next()?;
    let mut prefix = leading_indentation(first);
    for line in non_blank {
        let line_prefix = leading_indentation(line);
        let shared = prefix
            .bytes()
            .zip(line_prefix.bytes())
            .take_while(|(left, right)| left == right)
            .count();
        prefix = &prefix[..shared];
    }
    let prefix = prefix.to_owned();
    let body = lines
        .iter()
        .map(|line| {
            if is_blank(line) {
                (*line).to_owned()
            } else {
                line[prefix.len()..].to_owned()
            }
        })
        .collect();
    Some(IndentationBlock { prefix, body })
}

fn leading_indentation(line: &str) -> &str {
    let end = line.bytes().take_while(|byte| *byte == b' ' || *byte == b'\t').count();
    &line[..end]
}

/// Moves a block from one indentation level to another, or refuses.
///
/// `None` means some non-blank line did not start with `old_prefix`, which means
/// the caller's replacement is not a block at that level and re-basing it would
/// invent indentation nobody wrote.
fn rebase_indentation(value: &str, old_prefix: &str, target_prefix: &str) -> Option<String> {
    let mut rebased: Vec<String> = Vec::new();
    for line in value.split('\n') {
        if line.chars().all(|c| c == ' ' || c == '\t') {
            rebased.push(line.to_owned());
            continue;
        }
        let stripped = line.strip_prefix(old_prefix)?;
        rebased.push(format!("{target_prefix}{stripped}"));
    }
    Some(rebased.join("\n"))
}

fn utf16_len(value: &str) -> usize {
    value.chars().map(char::len_utf16).sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The incumbent TypeScript, transcribed, as an ORACLE for the span.
    ///
    /// `locateWorkspacePatchRecoveryCandidate` walked JavaScript string
    /// indices: line breaks on `"\n"` alone, one column per code unit, end at
    /// `max(start, end - 1)`. This is that loop, written the naive way, so the
    /// single-pass implementation above is graded against a statement of the
    /// rule rather than against itself.
    fn oracle_span(content: &str, start: usize, end: usize) -> PatchTargetCandidateSpan {
        let units: Vec<u16> = content.encode_utf16().collect();
        let point = |requested: usize| {
            let offset = requested.min(units.len());
            let mut line = 1usize;
            let mut column = 1usize;
            for unit in units.iter().take(offset) {
                if *unit == b'\n' as u16 {
                    line += 1;
                    column = 1;
                } else {
                    column += 1;
                }
            }
            (line, column)
        };
        let (start_line, start_column) = point(start);
        let (end_line, end_column) = point(start.max(end.saturating_sub(1)));
        PatchTargetCandidateSpan { start_line, start_column, end_line, end_column }
    }

    fn resolved(resolution: PatchTargetResolution) -> ResolvedPatchTarget {
        match resolution {
            PatchTargetResolution::Resolved(target) => target,
            other => panic!("expected a resolution, got {other:?}"),
        }
    }

    #[test]
    fn an_exact_unique_anchor_resolves_to_its_own_bytes() {
        let target = resolved(resolve_patch_target("head\nalpha()\ntail\n", "alpha()", "gamma()"));
        assert_eq!(target.match_kind, PatchMatchKind::Exact);
        assert_eq!(target.matched_source, "alpha()");
        assert_eq!(target.replacement, "gamma()");
        assert_eq!(target.start, 5);
        assert_eq!(target.end, 12);
    }

    #[test]
    fn a_multiline_exact_replacement_takes_the_documents_line_endings() {
        let target =
            resolved(resolve_patch_target("head\nalpha()\ntail\n", "alpha()", "gamma()\r\ndelta()"));
        assert_eq!(target.match_kind, PatchMatchKind::Exact);
        assert_eq!(target.replacement, "gamma()\ndelta()");
    }

    #[test]
    fn a_single_line_replacement_is_left_exactly_as_written() {
        // No newline in the replacement means no convention to convert, and
        // rewriting it anyway would corrupt a deliberate lone `\r` payload.
        let target = resolved(resolve_patch_target("a\r\nalpha()\r\nb\r\n", "alpha()", "beta()"));
        assert_eq!(target.replacement, "beta()");
    }

    #[test]
    fn an_anchor_that_begins_inside_indentation_is_refused() {
        assert_eq!(
            resolve_patch_target("      alpha()\n", "  alpha()", "  gamma()"),
            PatchTargetResolution::NoMatch
        );
    }

    #[test]
    fn an_anchor_at_a_line_start_is_not_treated_as_inside_indentation() {
        let target = resolved(resolve_patch_target("  alpha()\nbeta()\n", "  alpha()", "  gamma()"));
        assert_eq!(target.start, 0);
    }

    #[test]
    fn two_occurrences_refuse_rather_than_pick_one() {
        assert_eq!(
            resolve_patch_target("alpha()\nalpha()\n", "alpha()", "gamma()"),
            PatchTargetResolution::MultiMatch
        );
    }

    #[test]
    fn overlapping_occurrences_count_as_two() {
        assert_eq!(
            resolve_patch_target("aaaa", "aa", "bb"),
            PatchTargetResolution::MultiMatch,
            "stepping by the match length would call this unique"
        );
    }

    #[test]
    fn an_empty_anchor_matches_nothing() {
        assert_eq!(resolve_patch_target("alpha", "", "x"), PatchTargetResolution::NoMatch);
    }

    #[test]
    fn lf_anchors_recover_against_a_crlf_document() {
        let target = resolved(resolve_patch_target(
            "head\r\nalpha()\r\nbeta()\r\ntail\r\n",
            "alpha()\nbeta()",
            "gamma()\ndelta()",
        ));
        assert_eq!(target.match_kind, PatchMatchKind::LineEndings);
        assert_eq!(target.matched_source, "alpha()\r\nbeta()");
        assert_eq!(target.replacement, "gamma()\r\ndelta()");
        assert_eq!(&"head\r\nalpha()\r\nbeta()\r\ntail\r\n"[target.start..target.end], "alpha()\r\nbeta()");
    }

    #[test]
    fn a_lone_carriage_return_in_the_replacement_refuses_the_whole_ladder() {
        // A replacement whose line endings are neither LF nor CRLF cannot be
        // converted to the document's convention, and writing it verbatim would
        // plant a stray CR in the middle of a file.
        assert_eq!(
            resolve_patch_target("head\nalpha()\ntail\n", "alpha()", "gamma()\rdelta()"),
            PatchTargetResolution::NoMatch
        );
    }

    #[test]
    fn an_anchor_carrying_a_trailing_cr_still_matches_the_bytes_it_names() {
        // Not a refusal: the anchor is present, verbatim and unique, and the
        // exact rung only inspects the REPLACEMENT's convention. This is pinned
        // because a real corpus produces such anchors constantly — anything that
        // slices a CRLF file on `\n` leaves the `\r` attached — and the shipped
        // TypeScript resolves them the same way.
        let target = resolved(resolve_patch_target("head\nalpha()\r\n", "alpha()\r", "gamma()"));
        assert_eq!(target.match_kind, PatchMatchKind::Exact);
        assert_eq!(target.matched_source, "alpha()\r");
        assert_eq!(target.replacement, "gamma()");
    }

    #[test]
    fn a_lone_cr_anchor_is_refused_by_the_two_recovery_rungs() {
        // Rung one cannot help (no verbatim occurrence) and both recovery rungs
        // classify the anchor as `lone_cr` and decline, so the ladder ends in a
        // refusal rather than guessing where the CR was meant to go.
        assert_eq!(
            resolve_patch_target("head\r\nalpha()\r\nbeta()\r\n", "alpha()\rbeta()", "x"),
            PatchTargetResolution::NoMatch
        );
    }

    #[test]
    fn a_block_reproduced_at_another_nesting_level_is_relocated_and_re_based() {
        let content = "fn outer() {\n    if x {\n        alpha()\n        beta()\n    }\n}\n";
        let target = resolved(resolve_patch_target(
            content,
            "    alpha()\n    beta()",
            "    gamma()\n    delta()",
        ));
        assert_eq!(target.match_kind, PatchMatchKind::Indentation);
        assert_eq!(&content[target.start..target.end], "        alpha()\n        beta()");
        assert_eq!(target.replacement, "        gamma()\n        delta()");
    }

    #[test]
    fn a_block_at_the_same_nesting_level_is_not_an_indentation_recovery() {
        // Rung one already owns this, and rung three explicitly skips a window
        // whose prefix equals the anchor's.
        let content = "    alpha()\n    beta()\n";
        let target =
            resolved(resolve_patch_target(content, "    alpha()\n    beta()", "    gamma()\n    delta()"));
        assert_eq!(target.match_kind, PatchMatchKind::Exact);
    }

    #[test]
    fn a_blank_line_inside_a_block_does_not_collapse_its_common_prefix() {
        let content = "fn outer() {\n    if x {\n        alpha()\n\n        beta()\n    }\n}\n";
        let target = resolved(resolve_patch_target(
            content,
            "    alpha()\n\n    beta()",
            "    gamma()\n\n    delta()",
        ));
        assert_eq!(target.match_kind, PatchMatchKind::Indentation);
        assert_eq!(target.replacement, "        gamma()\n\n        delta()");
    }

    #[test]
    fn two_relocatable_blocks_refuse_rather_than_take_the_first() {
        let content = "  a()\n  b()\nx\n    a()\n    b()\n";
        assert_eq!(
            resolve_patch_target(content, "a()\nb()", "c()\nd()"),
            PatchTargetResolution::MultiMatch
        );
    }

    #[test]
    fn a_replacement_that_does_not_sit_at_the_anchors_level_is_refused() {
        let content = "fn outer() {\n        alpha()\n        beta()\n}\n";
        assert_eq!(
            resolve_patch_target(content, "    alpha()\n    beta()", "gamma()\ndelta()"),
            PatchTargetResolution::NoMatch,
            "the replacement does not start with the anchor's own prefix"
        );
    }

    #[test]
    fn a_single_line_anchor_never_reaches_the_indentation_rung() {
        assert_eq!(
            resolve_patch_target("        alpha()\n", "    alpha()", "    gamma()"),
            PatchTargetResolution::NoMatch
        );
    }

    #[test]
    fn utf16_offsets_are_published_next_to_the_byte_offsets() {
        // Two astral code points before the match: four UTF-16 code units,
        // eight UTF-8 bytes. A caller splicing with the wrong pair cuts a
        // surrogate in half.
        let content = "🙂🙂 target here";
        let target = resolved(resolve_patch_target(content, "target", "anchor"));
        assert_eq!(target.start, 9);
        assert_eq!(target.utf16_start, 5);
        assert_eq!(target.end, 15);
        assert_eq!(target.utf16_end, 11);
        let utf16: Vec<u16> = content.encode_utf16().collect();
        assert_eq!(
            String::from_utf16(&utf16[target.utf16_start..target.utf16_end]).unwrap(),
            "target"
        );
    }

    #[test]
    fn utf16_offsets_survive_the_line_ending_rung() {
        let content = "café\r\nalpha()\r\nbeta()\r\n";
        let target = resolved(resolve_patch_target(content, "alpha()\nbeta()", "x()\ny()"));
        assert_eq!(target.match_kind, PatchMatchKind::LineEndings);
        let utf16: Vec<u16> = content.encode_utf16().collect();
        assert_eq!(
            String::from_utf16(&utf16[target.utf16_start..target.utf16_end]).unwrap(),
            "alpha()\r\nbeta()"
        );
    }

    #[test]
    fn a_block_longer_than_the_document_is_zero_windows_not_a_huge_one() {
        assert_eq!(
            resolve_patch_target("a\n", "  x\n  y\n  z", "  p\n  q\n  r"),
            PatchTargetResolution::NoMatch
        );
    }

    #[test]
    fn an_anchor_over_the_line_cap_is_refused_by_the_indentation_rung() {
        let anchor: String =
            (0..MAX_INDENTATION_RECOVERY_LINE_COUNT + 1).map(|i| format!("  l{i}\n")).collect();
        let anchor = anchor.trim_end_matches('\n').to_owned();
        let content: String =
            (0..MAX_INDENTATION_RECOVERY_LINE_COUNT + 1).map(|i| format!("    l{i}\n")).collect();
        assert_eq!(
            resolve_patch_target(&content, &anchor, &anchor),
            PatchTargetResolution::NoMatch
        );
    }

    #[test]
    fn the_match_kind_wire_spelling_matches_the_typescript_vocabulary() {
        assert_eq!(PatchMatchKind::Exact.as_str(), "exact");
        assert_eq!(PatchMatchKind::LineEndings.as_str(), "line_endings");
        assert_eq!(PatchMatchKind::Indentation.as_str(), "indentation");
        assert_eq!(
            serde_json::to_value(PatchMatchKind::LineEndings).unwrap(),
            serde_json::json!("line_endings")
        );
    }

    #[test]
    fn the_resolution_serialises_with_a_status_tag_and_camel_case_offsets() {
        let value = serde_json::to_value(resolve_patch_target("a alpha b", "alpha", "beta")).unwrap();
        assert_eq!(value["status"], "resolved");
        assert_eq!(value["utf16Start"], 2);
        assert_eq!(value["utf16End"], 7);
        assert_eq!(value["matchKind"], "exact");
        assert_eq!(
            serde_json::to_value(PatchTargetResolution::MultiMatch).unwrap(),
            serde_json::json!({ "status": "multi_match" })
        );
    }

    #[test]
    fn a_resolved_span_carries_its_line_and_column() {
        let target = resolved(resolve_patch_target("head\nalpha()\ntail\n", "alpha()", "gamma()"));
        assert_eq!(
            target.candidate,
            PatchTargetCandidateSpan { start_line: 2, start_column: 1, end_line: 2, end_column: 7 }
        );
    }

    #[test]
    fn a_lone_carriage_return_does_not_start_a_line() {
        // The incumbent tested `value[index] === "\n"`, so a CR is an ordinary
        // column. A span in a CRLF document therefore sits one column further
        // along than a naive "line ending" count would put it, and the receipt
        // digest depends on which of the two this is.
        let content = "head\r\nalpha()\r\ntail\r\n";
        let target = resolved(resolve_patch_target(content, "alpha()", "gamma()"));
        assert_eq!(target.candidate, oracle_span(content, target.utf16_start, target.utf16_end));
        assert_eq!(target.candidate.start_line, 2);
        assert_eq!(target.candidate.start_column, 1);
    }

    #[test]
    fn a_column_counts_utf16_code_units_not_characters() {
        // Two astral characters before the anchor cost FOUR columns, because the
        // incumbent walked JavaScript string indices. Counting characters would
        // report three.
        let content = "\u{1F600}\u{1F600}alpha()\n";
        let target = resolved(resolve_patch_target(content, "alpha()", "gamma()"));
        assert_eq!(target.candidate.start_column, 5);
        assert_eq!(target.candidate, oracle_span(content, target.utf16_start, target.utf16_end));
    }

    #[test]
    fn an_end_point_inside_a_surrogate_pair_matches_the_incumbent() {
        // The match ENDS on an astral character, so `end - 1` addresses the low
        // surrogate. A char-wise walk would step past the whole pair and report
        // a column one too far.
        let content = "head\nalpha\u{1F600}\ntail\n";
        let target = resolved(resolve_patch_target(content, "alpha\u{1F600}", "gamma"));
        assert_eq!(target.candidate, oracle_span(content, target.utf16_start, target.utf16_end));
        // Column 7 is the LOW surrogate. A char-wise walk would step past the
        // whole pair and report 8.
        assert_eq!(target.candidate.end_column, 7);
    }

    #[test]
    fn every_rung_publishes_a_span_that_agrees_with_the_incumbent() {
        let cases: [(&str, &str, &str); 4] = [
            ("head\nalpha()\ntail\n", "alpha()", "gamma()"),
            ("head\r\n  alpha()\r\n  beta()\r\ntail\r\n", "  alpha()\n  beta()", "  gamma()"),
            (
                "fn outer() {\n        alpha()\n        beta()\n}\n",
                "    alpha()\n    beta()",
                "    gamma()",
            ),
            ("\u{FEFF}head\ncaf\u{E9}()\ntail\n", "caf\u{E9}()", "the()"),
        ];
        for (content, old_string, new_string) in cases {
            let target = resolved(resolve_patch_target(content, old_string, new_string));
            assert_eq!(
                target.candidate,
                oracle_span(content, target.utf16_start, target.utf16_end),
                "span disagreed with the incumbent for {content:?}"
            );
        }
    }

    #[test]
    fn a_span_survives_a_round_trip_through_the_wire_spelling() {
        // The trap this exists for: `rename_all` on the outer struct does not
        // rename the inner one's fields. If `PatchTargetCandidateSpan` ever
        // loses its own attribute the wire says `start_line` while the reader
        // looks for `startLine`, which arrives as `undefined` rather than as an
        // error.
        let target = resolved(resolve_patch_target("head\nalpha()\ntail\n", "alpha()", "gamma()"));
        let wire = serde_json::to_value(PatchTargetResolution::Resolved(target)).unwrap();
        let candidate = &wire["candidate"];
        assert_eq!(candidate["startLine"], 2);
        assert_eq!(candidate["startColumn"], 1);
        assert_eq!(candidate["endLine"], 2);
        assert_eq!(candidate["endColumn"], 7);
        assert!(candidate.get("start_line").is_none(), "snake_case leaked onto the wire");
    }
}

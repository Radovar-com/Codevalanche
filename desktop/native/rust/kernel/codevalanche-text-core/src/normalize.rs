//! Whitespace and indentation normalization, used **only** to build comparison
//! keys.
//!
//! Nothing in this module ever touches bytes that get written. A mutation
//! always writes exactly what the caller supplied; normalization exists so that
//! when an exact anchor fails and the kernel is permitted to look for the same
//! code formatted differently, "differently" has a definition that is written
//! down, deterministic, and testable. The moment a normalizer's output reaches
//! a file, the product has silently reformatted a user's source — so the
//! outputs here are keys, and keys are compared, never persisted.
//!
//! The one exception is [`reindent_block`], which *does* produce text meant to
//! be inserted. It is here because it is indentation arithmetic, and it changes
//! only leading whitespace: the caller's own characters, in the caller's own
//! order, moved horizontally.
//!
//! ## Column counting
//!
//! Tab stops are computed over Unicode scalar values, matching
//! [`crate::Position`]'s definition of a column. A wide CJK glyph or an emoji
//! therefore counts as one column even though a terminal renders it as two.
//! Editors disagree about this; a definition that is merely approximate is
//! survivable, one that drifts silently between releases is not.

use serde::{Deserialize, Serialize};

/// Largest tab width [`expand_tabs`] will honor.
///
/// The signature returns a `String` and so has no way to refuse, and the width
/// is caller-supplied: without a clamp, one tab and a width of `usize::MAX`
/// asks for an allocation the size of the address space. Above this the width
/// is clamped rather than obeyed.
pub const MAX_TAB_WIDTH: usize = 256;

/// Indent deltas wider than this are treated as noise by [`detect_indent`].
///
/// A single statement continuation aligned under a 40-column open paren is not
/// evidence of a 40-space indent unit, and letting it into the histogram is how
/// indent detection produces an answer no file actually uses.
const MAX_TRACKED_INDENT: usize = 16;

/// The width reported when the text offers no evidence, and the width reported
/// for a tab-indented file.
const CONVENTIONAL_INDENT_WIDTH: usize = 4;

/// Which formatting differences a comparison key is allowed to ignore.
///
/// Every field is off by default. Tolerance is a decision the caller makes per
/// operation and can be shown in a receipt: "we relocated this patch by
/// ignoring indentation" is a reviewable sentence, "we found it somehow" is
/// not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizeOptions {
    /// Drop the run of whitespace at the start of the line.
    pub trim_leading: bool,
    /// Drop the run of whitespace at the end of the line. This is also what
    /// makes a CRLF line compare equal to its LF twin: the `\r` is trailing
    /// whitespace.
    pub trim_trailing: bool,
    /// Collapse each run of whitespace *between* non-whitespace characters to a
    /// single space. Leading and trailing runs are left to the trim flags, so
    /// enabling this alone does not destroy indentation.
    pub collapse_inner_whitespace: bool,
    /// ASCII-only case folding. Deliberately not Unicode case folding: full
    /// folding needs tables this crate refuses to vendor, and a half-applied
    /// Unicode fold is worse than an honest ASCII one.
    pub ascii_lowercase: bool,
    /// Expand tabs to this many columns before anything else. Zero means leave
    /// tabs alone, which is what keeps [`EXACT`](Self::EXACT) an identity.
    pub tab_width: usize,
    /// Drop lines that are empty or contain only whitespace. Applies to
    /// [`normalize_text`] only; a per-line normalizer cannot delete its own
    /// line without lying about the line number.
    pub drop_blank_lines: bool,
}

impl NormalizeOptions {
    /// No tolerance at all: the key is the line.
    ///
    /// This is the default because an anchor that matched under an unrequested
    /// tolerance is an anchor that matched the wrong code.
    pub const EXACT: Self = Self {
        trim_leading: false,
        trim_trailing: false,
        collapse_inner_whitespace: false,
        ascii_lowercase: false,
        tab_width: 0,
        drop_blank_lines: false,
    };

    /// Ignore leading and trailing whitespace, nothing else.
    ///
    /// This is the tolerance that survives the overwhelmingly common drift: a
    /// block moved into or out of a nesting level, or a file whose line endings
    /// changed. Inner spacing is still significant, so `a + b` and `a+b` remain
    /// different code.
    pub const INDENT_TOLERANT: Self = Self {
        trim_leading: true,
        trim_trailing: true,
        collapse_inner_whitespace: false,
        ascii_lowercase: false,
        tab_width: 0,
        drop_blank_lines: false,
    };

    /// Ignore every whitespace difference a formatter can introduce.
    ///
    /// Reserved for a last-resort relocation attempt, because it also erases
    /// differences that matter inside string literals and in
    /// whitespace-sensitive languages.
    pub const AGGRESSIVE: Self = Self {
        trim_leading: true,
        trim_trailing: true,
        collapse_inner_whitespace: true,
        ascii_lowercase: false,
        tab_width: 4,
        drop_blank_lines: true,
    };
}

impl Default for NormalizeOptions {
    fn default() -> Self {
        Self::EXACT
    }
}

/// The comparison key for a single line.
///
/// Order is fixed and matters: tabs expand first (a tab's width depends on the
/// columns before it, so trimming first would move the tab stops), then inner
/// whitespace collapses, then the ends are trimmed, then ASCII case folds.
///
/// A line consisting only of whitespace has no "inner" and no way to tell its
/// leading run from its trailing one, so either trim flag clears it. Without
/// that rule a blank CRLF line and a blank LF line would compare unequal under
/// [`NormalizeOptions::INDENT_TOLERANT`], which is exactly the difference the
/// caller asked to ignore.
pub fn normalize_line(line: &str, options: &NormalizeOptions) -> String {
    let expanded = expand_tabs(line, options.tab_width);

    let mut result = if expanded.trim().is_empty() {
        if options.trim_leading || options.trim_trailing {
            String::new()
        } else {
            expanded
        }
    } else {
        let start = expanded.len() - expanded.trim_start().len();
        let end = expanded.trim_end().len();
        let mut built = String::with_capacity(expanded.len());
        if !options.trim_leading {
            built.push_str(&expanded[..start]);
        }
        if options.collapse_inner_whitespace {
            push_collapsed(&mut built, &expanded[start..end]);
        } else {
            built.push_str(&expanded[start..end]);
        }
        if !options.trim_trailing {
            built.push_str(&expanded[end..]);
        }
        built
    };

    if options.ascii_lowercase {
        result = result.to_ascii_lowercase();
    }
    result
}

/// The comparison key for a whole document, one normalized line per line,
/// rejoined with `\n`.
///
/// The trailing newline is not part of any line, so a file with a final newline
/// and one without produce the same key. That is intentional: "someone's editor
/// added a final newline" is never the difference an anchor should trip over.
/// It is also why this output is a key and not text — round-tripping it back to
/// disk would silently delete that newline.
pub fn normalize_text(text: &str, options: &NormalizeOptions) -> String {
    let mut out = String::with_capacity(text.len());
    let mut first = true;
    for line in split_lines(text) {
        let normalized = normalize_line(line, options);
        if options.drop_blank_lines && normalized.chars().all(char::is_whitespace) {
            continue;
        }
        if !first {
            out.push('\n');
        }
        out.push_str(&normalized);
        first = false;
    }
    out
}

/// Replaces tabs with spaces up to the next tab stop.
///
/// A tab advances to the next multiple of `tab_width`; it is not `tab_width`
/// spaces. Blind repetition is the bug that makes `a\tb` and `abc\td` line up
/// in the normalizer and nowhere else, which turns indentation-tolerant
/// matching into indentation-*wrong* matching.
///
/// `tab_width` of zero returns the line unchanged, which is what keeps
/// [`NormalizeOptions::EXACT`] an identity. Widths above [`MAX_TAB_WIDTH`] are
/// clamped.
pub fn expand_tabs(line: &str, tab_width: usize) -> String {
    if tab_width == 0 || !line.contains('\t') {
        return line.to_owned();
    }
    let width = tab_width.min(MAX_TAB_WIDTH);
    let mut out = String::with_capacity(line.len() + width);
    let mut column = 0usize;
    for ch in line.chars() {
        if ch == '\t' {
            let advance = width - (column % width);
            for _ in 0..advance {
                out.push(' ');
            }
            column += advance;
        } else {
            out.push(ch);
            column += 1;
        }
    }
    out
}

/// Borrows the run of whitespace the line starts with.
///
/// Returned as a borrowed slice of the original characters, not as a count or a
/// column, because [`reindent_block`] shifts blocks by manipulating these exact
/// characters. Converting to columns and back is how a tab-indented file comes
/// out of an edit indented with spaces.
///
/// A whitespace-only line is entirely leading whitespace.
pub fn leading_whitespace(line: &str) -> &str {
    let rest = line.trim_start();
    &line[..line.len() - rest.len()]
}

/// What one indentation level looks like in a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndentStyle {
    /// True when tabs, not spaces, carry the indentation.
    pub uses_tabs: bool,
    /// Columns per level. For a tab-indented document this is a display
    /// convention (4), not a measurement: how wide a tab renders is a setting
    /// in the reader's editor and nothing in the bytes reveals it.
    pub width: usize,
}

/// Infers the indentation style from the text itself.
///
/// Tabs win over spaces only by majority of indented lines, and the width comes
/// from a histogram of *increases* between consecutive non-blank lines rather
/// than from absolute indents. Absolute indents are dominated by deeply nested
/// code and would report 8 for a 2-space file with one nested block; the step
/// between two adjacent lines is the thing that actually equals one level.
///
/// Never returns a width of zero, including for empty input: callers build
/// indent strings from this, and a zero width produces an empty indent that
/// silently flattens whatever it is applied to.
pub fn detect_indent(text: &str) -> IndentStyle {
    let mut tab_lines = 0usize;
    let mut space_lines = 0usize;
    let mut increases = [0usize; MAX_TRACKED_INDENT + 1];
    let mut smallest_positive = usize::MAX;
    let mut previous: Option<usize> = None;

    for line in text.split('\n') {
        if line.trim().is_empty() {
            continue;
        }
        let indent = leading_whitespace(line);
        if indent.contains('\t') {
            tab_lines += 1;
            // A tab-indented line carries no space-column signal, and pairing
            // it with the next line would manufacture a fake delta.
            previous = None;
            continue;
        }
        if !indent.chars().all(|ch| ch == ' ') {
            // Exotic whitespace (NBSP, form feed). Real, but no evidence about
            // the unit, so it breaks the chain instead of poisoning it.
            previous = None;
            continue;
        }
        let spaces = indent.len();
        if spaces > 0 {
            space_lines += 1;
            if spaces < smallest_positive {
                smallest_positive = spaces;
            }
        }
        if let Some(prev) = previous {
            if spaces > prev {
                let delta = spaces - prev;
                if delta <= MAX_TRACKED_INDENT {
                    increases[delta] += 1;
                }
            }
        }
        previous = Some(spaces);
    }

    let uses_tabs = tab_lines > space_lines;
    if uses_tabs {
        return IndentStyle { uses_tabs: true, width: CONVENTIONAL_INDENT_WIDTH };
    }

    // Ascending scan with a strict `>` makes the smallest delta win a tie, so
    // the answer does not depend on hash order or on where in the file the
    // evidence appeared.
    let mut best = 0usize;
    let mut best_count = 0usize;
    for (delta, count) in increases.iter().enumerate().skip(1) {
        if *count > best_count {
            best_count = *count;
            best = delta;
        }
    }
    let width = if best > 0 {
        best
    } else if smallest_positive != usize::MAX {
        smallest_positive.min(MAX_TRACKED_INDENT)
    } else {
        CONVENTIONAL_INDENT_WIDTH
    };
    IndentStyle { uses_tabs: false, width }
}

/// Shifts a whole block so its first non-blank line sits at `target_indent`,
/// preserving the relative indentation of every other line.
///
/// This is what makes an inserted function body land inside a class instead of
/// at column zero, and it dedents as readily as it indents.
///
/// The shift is prefix arithmetic on the actual whitespace characters, never a
/// conversion to columns: converting would rewrite a tab-indented block into
/// spaces, a formatting change the caller never asked for. A line indented less
/// than the block's own first line has that shortfall removed from the end of
/// `target_indent`; a line whose whitespace diverges in kind (tabs where the
/// first line used spaces) is snapped to `target_indent` rather than converted,
/// because inventing a tab-to-space ratio is inventing the reader's settings.
///
/// Blank lines come out empty. Preserving their stale indentation is how an
/// inserted body arrives carrying trailing-whitespace lint failures; a `\r` is
/// kept so a CRLF block stays CRLF.
pub fn reindent_block(block: &str, target_indent: &str) -> String {
    if block.is_empty() {
        return String::new();
    }
    let lines = split_lines(block);
    let base = match lines.iter().find(|line| !line.trim().is_empty()) {
        Some(first) => leading_whitespace(first),
        // Nothing but blank lines: there is no first line to align, and
        // rewriting whitespace-only content would be a mutation, not a shift.
        None => return block.to_owned(),
    };

    let mut out = String::with_capacity(block.len() + target_indent.len() * lines.len());
    for (index, line) in lines.iter().enumerate() {
        if index > 0 {
            out.push('\n');
        }
        if line.trim().is_empty() {
            if line.ends_with('\r') {
                out.push('\r');
            }
            continue;
        }
        let indent = leading_whitespace(line);
        if let Some(extra) = indent.strip_prefix(base) {
            out.push_str(target_indent);
            out.push_str(extra);
        } else if base.starts_with(indent) {
            let shortfall = base.len() - indent.len();
            let shortened = target_indent.len().saturating_sub(shortfall);
            let keep = floor_char_boundary(target_indent, shortened);
            out.push_str(&target_indent[..keep]);
        } else {
            out.push_str(target_indent);
        }
        out.push_str(&line[indent.len()..]);
    }
    if block.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// Splits into line contents, dropping only the terminator.
///
/// A `\r` stays attached to its line so that a CRLF document rejoined with
/// `\n` reproduces itself; the trims are what remove it when the caller asked
/// for that.
fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.strip_suffix('\n').unwrap_or(text).split('\n').collect()
}

/// Appends `core` with every internal whitespace run reduced to one space.
/// `core` is expected to have no leading or trailing whitespace.
fn push_collapsed(out: &mut String, core: &str) {
    let mut in_run = false;
    for ch in core.chars() {
        if ch.is_whitespace() {
            if !in_run {
                out.push(' ');
                in_run = true;
            }
        } else {
            out.push(ch);
            in_run = false;
        }
    }
}

/// Largest index `<= idx` that is a UTF-8 boundary of `text`.
///
/// Truncating an indent string by a byte count can land mid-character when the
/// indent contains multi-byte whitespace; slicing there panics.
fn floor_char_boundary(text: &str, idx: usize) -> usize {
    if idx >= text.len() {
        return text.len();
    }
    let mut at = idx;
    while at > 0 && !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_exact() {
        assert_eq!(NormalizeOptions::default(), NormalizeOptions::EXACT);
    }

    #[test]
    fn const_shapes_are_what_callers_expect() {
        let exact = NormalizeOptions::EXACT;
        assert!(!exact.trim_leading && !exact.trim_trailing);
        assert!(!exact.collapse_inner_whitespace && !exact.ascii_lowercase);
        assert_eq!(exact.tab_width, 0);
        assert!(!exact.drop_blank_lines);

        let tolerant = NormalizeOptions::INDENT_TOLERANT;
        assert!(tolerant.trim_leading && tolerant.trim_trailing);
        assert!(!tolerant.collapse_inner_whitespace);
        assert_eq!(tolerant.tab_width, 0);
        assert!(!tolerant.drop_blank_lines);

        let aggressive = NormalizeOptions::AGGRESSIVE;
        assert!(aggressive.trim_leading && aggressive.trim_trailing);
        assert!(aggressive.collapse_inner_whitespace);
        assert_eq!(aggressive.tab_width, 4);
        assert!(aggressive.drop_blank_lines);
    }

    #[test]
    fn exact_is_an_identity_on_every_shape_of_line() {
        for line in ["", "   ", "\tfn main() {", "a  b\t c ", "héllo 🙂 e\u{301}", "x\r"] {
            assert_eq!(normalize_line(line, &NormalizeOptions::EXACT), line, "line {line:?}");
        }
    }

    #[test]
    fn trim_leading_only_keeps_the_tail() {
        let options = NormalizeOptions { trim_leading: true, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line("    let x = 1;   ", &options), "let x = 1;   ");
    }

    #[test]
    fn trim_trailing_only_keeps_the_indent() {
        let options = NormalizeOptions { trim_trailing: true, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line("    let x = 1;   ", &options), "    let x = 1;");
    }

    #[test]
    fn collapse_leaves_indentation_alone() {
        let options =
            NormalizeOptions { collapse_inner_whitespace: true, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line("    a   +    b  ", &options), "    a + b  ");
    }

    #[test]
    fn collapse_folds_mixed_whitespace_runs() {
        let options =
            NormalizeOptions { collapse_inner_whitespace: true, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line("a \t \u{a0} b", &options), "a b");
    }

    #[test]
    fn ascii_lowercase_does_not_touch_non_ascii() {
        let options = NormalizeOptions { ascii_lowercase: true, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line("CAFÉ ÎN Ș", &options), "cafÉ În Ș");
    }

    #[test]
    fn tab_expansion_precedes_trimming_so_stops_are_real() {
        let options = NormalizeOptions { tab_width: 4, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line("ab\tc", &options), "ab  c");
        let trimmed =
            NormalizeOptions { tab_width: 4, trim_leading: true, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line("\t\tc", &trimmed), "c");
    }

    #[test]
    fn expand_tabs_honours_stops_not_repetition() {
        assert_eq!(expand_tabs("a\tb", 4), "a   b");
        assert_eq!(expand_tabs("ab\tc", 4), "ab  c");
        assert_eq!(expand_tabs("abc\td", 4), "abc d");
        assert_eq!(expand_tabs("abcd\te", 4), "abcd    e");
        assert_eq!(expand_tabs("\ta", 4), "    a");
        assert_eq!(expand_tabs("a\tb", 8), "a       b");
        assert_eq!(expand_tabs("a\t\tb", 4), "a       b");
    }

    #[test]
    fn expand_tabs_width_one_is_a_single_space() {
        assert_eq!(expand_tabs("a\tb\tc", 1), "a b c");
    }

    #[test]
    fn expand_tabs_zero_width_is_identity() {
        assert_eq!(expand_tabs("\ta\t", 0), "\ta\t");
        assert_eq!(expand_tabs("", 4), "");
        assert_eq!(expand_tabs("no tabs here", 4), "no tabs here");
    }

    #[test]
    fn expand_tabs_clamps_an_absurd_width() {
        let expanded = expand_tabs("\t", usize::MAX);
        assert_eq!(expanded.len(), MAX_TAB_WIDTH);
        assert!(expanded.chars().all(|ch| ch == ' '));
    }

    #[test]
    fn expand_tabs_counts_scalars_not_bytes() {
        // é is two bytes, one scalar: the tab stop is at column 4, so three
        // spaces, not two.
        assert_eq!(expand_tabs("é\tx", 4), "é   x");
        // A combining mark is its own scalar, so "e" + U+0301 occupies two.
        assert_eq!(expand_tabs("e\u{301}\tx", 4), "e\u{301}  x");
        // An emoji renders double-width but counts as one scalar, by contract.
        assert_eq!(expand_tabs("🙂\tx", 4), "🙂   x");
    }

    #[test]
    fn carriage_return_is_trailing_whitespace() {
        let options = NormalizeOptions::INDENT_TOLERANT;
        assert_eq!(normalize_line("let x = 1;\r", &options), "let x = 1;");
        assert_eq!(
            normalize_line("  let x = 1;\r", &options),
            normalize_line("let x = 1;", &options)
        );
    }

    #[test]
    fn a_whitespace_only_line_is_cleared_by_either_trim() {
        let leading = NormalizeOptions { trim_leading: true, ..NormalizeOptions::EXACT };
        let trailing = NormalizeOptions { trim_trailing: true, ..NormalizeOptions::EXACT };
        for options in [leading, trailing, NormalizeOptions::INDENT_TOLERANT] {
            assert_eq!(normalize_line("   \t \r", &options), "");
            assert_eq!(normalize_line("", &options), "");
        }
        assert_eq!(normalize_line("   ", &NormalizeOptions::EXACT), "   ");
    }

    #[test]
    fn normalize_text_drops_the_trailing_newline() {
        let options = NormalizeOptions::EXACT;
        assert_eq!(normalize_text("a\nb\n", &options), "a\nb");
        assert_eq!(normalize_text("a\nb", &options), "a\nb");
        assert_eq!(normalize_text("a\nb\n", &options), normalize_text("a\nb", &options));
    }

    #[test]
    fn normalize_text_handles_degenerate_documents() {
        let options = NormalizeOptions::EXACT;
        assert_eq!(normalize_text("", &options), "");
        assert_eq!(normalize_text("\n", &options), "");
        assert_eq!(normalize_text("\n\n", &options), "\n");
        assert_eq!(normalize_text("a\n\n", &options), "a\n");
    }

    #[test]
    fn normalize_text_drops_blank_lines_when_asked() {
        let options = NormalizeOptions::AGGRESSIVE;
        assert_eq!(normalize_text("a\n\n   \n\tb\n", &options), "a\nb");
        let kept = NormalizeOptions { drop_blank_lines: false, ..NormalizeOptions::AGGRESSIVE };
        assert_eq!(normalize_text("a\n\n   \n\tb\n", &kept), "a\n\n\nb");
    }

    #[test]
    fn crlf_and_lf_documents_share_a_key_under_indent_tolerance() {
        let options = NormalizeOptions::INDENT_TOLERANT;
        let crlf = "fn main() {\r\n    let x = 1;\r\n}\r\n";
        let lf = "fn main() {\n  let x = 1;\n}\n";
        assert_eq!(normalize_text(crlf, &options), normalize_text(lf, &options));
        assert_ne!(
            normalize_text(crlf, &NormalizeOptions::EXACT),
            normalize_text(lf, &NormalizeOptions::EXACT)
        );
    }

    #[test]
    fn leading_whitespace_borrows_the_exact_prefix() {
        assert_eq!(leading_whitespace(""), "");
        assert_eq!(leading_whitespace("x"), "");
        assert_eq!(leading_whitespace("   x"), "   ");
        assert_eq!(leading_whitespace("\t \tx"), "\t \t");
        assert_eq!(leading_whitespace("    "), "    ");
        assert_eq!(leading_whitespace("\u{a0}x"), "\u{a0}");
        assert_eq!(leading_whitespace("🙂 x"), "");
    }

    #[test]
    fn detect_indent_reads_the_step_between_lines() {
        let two = "def f():\n  if x:\n    return 1\n  return 0\n";
        assert_eq!(detect_indent(two), IndentStyle { uses_tabs: false, width: 2 });

        let four = "fn a() {\n    if x {\n        b();\n    }\n}\n";
        assert_eq!(detect_indent(four), IndentStyle { uses_tabs: false, width: 4 });
    }

    #[test]
    fn detect_indent_reports_tabs_by_majority() {
        let tabs = "fn a() {\n\tif x {\n\t\tb();\n\t}\n}\n";
        assert_eq!(detect_indent(tabs), IndentStyle { uses_tabs: true, width: 4 });

        // One stray tab does not outvote four space-indented lines.
        let mostly_spaces = "a\n  b\n    c\n  d\n\te\n";
        assert!(!detect_indent(mostly_spaces).uses_tabs);
    }

    #[test]
    fn detect_indent_never_reports_zero_width() {
        assert_eq!(detect_indent(""), IndentStyle { uses_tabs: false, width: 4 });
        assert_eq!(detect_indent("a\nb\nc\n"), IndentStyle { uses_tabs: false, width: 4 });
        assert_eq!(detect_indent("\n\n   \n"), IndentStyle { uses_tabs: false, width: 4 });
    }

    #[test]
    fn detect_indent_falls_back_to_the_smallest_indent_seen() {
        // No increase between consecutive non-blank lines, so the histogram is
        // empty and the shallowest positive indent is the only evidence.
        assert_eq!(detect_indent("      a\n      b\n"), IndentStyle { uses_tabs: false, width: 6 });
    }

    #[test]
    fn detect_indent_ignores_absurd_continuation_alignment() {
        // A 40-column continuation is not an indent unit; the 2-space steps are.
        let text = "a\n  b\n    c\n                                        d\n";
        assert_eq!(detect_indent(text).width, 2);
    }

    #[test]
    fn reindent_lands_a_body_inside_a_class() {
        let block = "def greet(self):\n    return 1\n";
        assert_eq!(reindent_block(block, "    "), "    def greet(self):\n        return 1\n");
    }

    #[test]
    fn reindent_dedents_as_well_as_indents() {
        let block = "        if x:\n            return 1\n";
        assert_eq!(reindent_block(block, ""), "if x:\n    return 1\n");
    }

    #[test]
    fn reindent_preserves_tabs_rather_than_converting() {
        let block = "\tif x {\n\t\ty();\n\t}\n";
        assert_eq!(reindent_block(block, "\t\t"), "\t\tif x {\n\t\t\ty();\n\t\t}\n");
    }

    #[test]
    fn reindent_blanks_out_stale_indentation_on_empty_lines() {
        let block = "    a\n      \n    b\n";
        assert_eq!(reindent_block(block, "  "), "  a\n\n  b\n");
    }

    #[test]
    fn reindent_keeps_a_crlf_blank_line_crlf() {
        let block = "    a\r\n    \r\n    b\r\n";
        assert_eq!(reindent_block(block, ""), "a\r\n\r\nb\r\n");
    }

    #[test]
    fn reindent_preserves_the_trailing_newline_exactly() {
        assert_eq!(reindent_block("a\nb", "  "), "  a\n  b");
        assert_eq!(reindent_block("a\nb\n", "  "), "  a\n  b\n");
    }

    #[test]
    fn reindent_shortens_the_target_for_a_shallower_line() {
        // The closing brace sits one level out from the block's first line.
        let block = "        return x;\n    }\n";
        assert_eq!(reindent_block(block, "        "), "        return x;\n    }\n");
        assert_eq!(reindent_block(block, "    "), "    return x;\n}\n");
    }

    #[test]
    fn reindent_snaps_divergent_whitespace_instead_of_guessing_a_ratio() {
        let block = "    a\n\tb\n";
        assert_eq!(reindent_block(block, "  "), "  a\n  b\n");
    }

    #[test]
    fn reindent_handles_degenerate_blocks() {
        assert_eq!(reindent_block("", "    "), "");
        assert_eq!(reindent_block("\n\n", "    "), "\n\n");
        assert_eq!(reindent_block("   \n", "    "), "   \n");
        assert_eq!(reindent_block("a", ""), "a");
    }

    #[test]
    fn reindent_survives_multibyte_indentation() {
        // A non-breaking space is whitespace and two bytes wide; truncating the
        // target by a byte count must not split it.
        let block = "\u{a0}\u{a0}a\n\u{a0}b\n";
        let out = reindent_block(block, "\u{a0}\u{a0}\u{a0}");
        assert_eq!(out, "\u{a0}\u{a0}\u{a0}a\n\u{a0}\u{a0}b\n");
    }

    #[test]
    fn reindent_leaves_unicode_content_untouched() {
        let block = "  🙂 = 'e\u{301}';\n";
        assert_eq!(reindent_block(block, "\t"), "\t🙂 = 'e\u{301}';\n");
    }

    #[test]
    fn adversarial_whitespace_bomb_stays_linear_and_correct() {
        // 20k tabs on one line, expanded at width 8 and then trimmed away.
        let line = "\t".repeat(20_000);
        let options =
            NormalizeOptions { tab_width: 8, trim_leading: true, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line(&line, &options), "");
        // Same line with content: 20k tabs is 160k columns.
        let with_content = format!("{line}x");
        let options = NormalizeOptions { tab_width: 8, ..NormalizeOptions::EXACT };
        assert_eq!(normalize_line(&with_content, &options).len(), 20_000 * 8 + 1);
    }

    #[test]
    fn adversarial_document_of_only_blank_lines_normalizes_to_nothing() {
        let text = "   \r\n".repeat(500);
        assert_eq!(normalize_text(&text, &NormalizeOptions::AGGRESSIVE), "");
        assert_eq!(detect_indent(&text), IndentStyle { uses_tabs: false, width: 4 });
    }

    #[test]
    fn options_serialize_as_camel_case() {
        let json = serde_json::to_string(&NormalizeOptions::AGGRESSIVE).unwrap();
        assert!(json.contains("\"trimLeading\":true"), "{json}");
        assert!(json.contains("\"collapseInnerWhitespace\":true"), "{json}");
        assert!(json.contains("\"asciiLowercase\":false"), "{json}");
        assert!(json.contains("\"tabWidth\":4"), "{json}");
        assert!(json.contains("\"dropBlankLines\":true"), "{json}");
        let back: NormalizeOptions = serde_json::from_str(&json).unwrap();
        assert_eq!(back, NormalizeOptions::AGGRESSIVE);
    }

    #[test]
    fn indent_style_serializes_as_camel_case() {
        let json = serde_json::to_string(&IndentStyle { uses_tabs: true, width: 4 }).unwrap();
        assert_eq!(json, "{\"usesTabs\":true,\"width\":4}");
        let back: IndentStyle = serde_json::from_str(&json).unwrap();
        assert_eq!(back, IndentStyle { uses_tabs: true, width: 4 });
    }
}

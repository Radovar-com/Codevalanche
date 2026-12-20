//! Finding where an edit meant to land when its exact anchor no longer
//! matches.
//!
//! This is real value: an agent that indented its anchor differently, or that
//! reproduced a block a formatter has since rewrapped, should not lose its
//! turn. It is also the mechanism by which an edit lands somewhere the caller
//! did not mean, so every relaxation here is opt-in, bounded, and recorded in
//! the result as an [`AnchorResolution`] the receipt carries.
//!
//! ## The ladder
//!
//! Three rungs, in this order, stopping at the first one that produces exactly
//! one answer:
//!
//! 1. byte-exact literal search;
//! 2. whole-line comparison under
//!    [`NormalizeOptions::INDENT_TOLERANT`] — only when the caller asked for
//!    [`AnchorTolerance::Indentation`] or looser;
//! 3. similarity relocation above `min_relocation_score` — only when the caller
//!    asked for [`AnchorTolerance::Similarity`].
//!
//! ## Multiple matches at a rung is a refusal
//!
//! Not a reason to descend, and never a reason to take the first. Descending
//! would be strictly worse than refusing: a looser rung finding one answer does
//! not mean the two exact matches stopped existing, it means the looser rung
//! ranked one of them — or something else entirely — above the other. The
//! caller would then read "relocated" on a receipt for an edit that had two
//! perfectly good exact homes and got neither reviewed. So an ambiguous rung
//! ends the search with [`RelocateReport::best`] left `None`, and
//! [`resolve_unique`] turns that into `AnchorAmbiguous` carrying the count and
//! the first ten 1-based line numbers.
//!
//! ## Reporting versus refusing
//!
//! [`locate_anchor`] reports: it takes no path and returns a
//! [`RelocateReport`] whose `best` is the answer and whose `candidates` are the
//! evidence. [`resolve_unique`] decides: it takes the path, so its refusals can
//! name the file the user has to look at.
//!
//! ## What a relocated span covers
//!
//! Rung 1 returns exactly the matched bytes. Rungs 2 and 3 match *lines*, so
//! their spans start at the beginning of the first matched line and include the
//! target's own indentation. A caller that splices the anchor's replacement
//! verbatim into such a span lands it at the anchor's old nesting level, which
//! is a real way to produce broken source. The intended composition is
//! [`codevalanche_text_core::normalize::reindent_block`] with the
//! [`codevalanche_text_core::normalize::leading_whitespace`] of the first matched
//! line: that pairs exactly with a whole-line span and produces correct output
//! for one-line and many-line anchors alike. [`AnchorResolution`] on the result
//! is what tells the caller it has to.

use serde::{Deserialize, Serialize};

use codevalanche_text_core::lines::{split_lines, LineIndex};
use codevalanche_text_core::normalize::{normalize_line, NormalizeOptions};
use codevalanche_text_core::search::literal::{count_occurrences, find_all_with, SearchOptions};
use codevalanche_text_core::similarity::{locate_block, RelocationOptions};
use codevalanche_text_core::{ByteSpan, LineSpan, TextLimits};

use crate::error::{WorkspaceError, WorkspaceErrorCode, WorkspaceResult};
use crate::intent::{AnchorResolution, AnchorTolerance, MutationOptions};

/// How many places a report will name.
///
/// Ten is what [`WorkspaceError::with_occurrences`] keeps, so collecting more
/// would be work whose only destination is a truncation. It also bounds the
/// scan: a three-byte anchor in a large file can occur a million times, and a
/// refusal that allocates a million line numbers to say "this is ambiguous" is
/// its own denial of service.
const MAX_REPORTED_OCCURRENCES: usize = 10;

/// U+2026, the character a model emits when it abbreviates the code it is
/// quoting back.
const ELLIPSIS: char = '\u{2026}';

/// The ASCII spelling of the same abbreviation, refused only when it is the
/// entire content of a line.
const ELISION_LINE: &str = "...";

/// One place an anchor resolved to, with the rung that answered.
///
/// `resolution` is not decoration. An edit that matched exactly and an edit
/// that was relocated by similarity are different events for a reviewer, and
/// the only moment the difference is known is here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorMatch {
    /// The bytes to replace. Exactly the matched text at rung 1; whole lines,
    /// indentation included, at rungs 2 and 3 — see the module docs for why
    /// that is the convention that composes with `reindent_block`.
    pub span: codevalanche_text_core::ByteSpan,
    /// Which rung answered, and at what confidence when it was similarity.
    pub resolution: crate::intent::AnchorResolution,
    /// 1-based line the span starts on. 1-based because every other line
    /// number that reaches a user — the ambiguity list, the cockpit gutter, a
    /// compiler — is 1-based, and a report that mixes the two conventions gets
    /// misread exactly once per reader.
    pub line: usize,
}

/// What the ladder found, and how far down it had to go.
///
/// `best` is the answer; `candidates` is the evidence. They are separate
/// because an ambiguous rung has evidence and no answer, and a caller reading
/// only `candidates` would otherwise be one `[0]` away from the failure this
/// whole module exists to prevent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocateReport {
    /// The single place the anchor resolved to, or `None` when the answering
    /// rung found nothing or found more than one thing.
    pub best: Option<AnchorMatch>,
    /// Every place the answering rung found, capped at ten, in a stable order:
    /// ascending by position for the exact and indentation rungs, best score
    /// first for the similarity rung.
    pub candidates: Vec<AnchorMatch>,
    /// How many byte-exact occurrences exist, regardless of which rung
    /// answered. Always populated, because rung 1 always runs — and because
    /// "the exact anchor occurs twice" stays true after a looser rung picks
    /// one of them.
    pub exact_count: usize,
    /// The rung the ladder stopped at: the one that answered, or the loosest
    /// one the caller permitted when nothing answered.
    pub tolerance_used: crate::intent::AnchorTolerance,
}

/// Runs the ladder and reports what it found, without deciding whether that is
/// good enough.
///
/// Takes no path on purpose: a report is not a refusal, so it has nothing to
/// name. The refusals it can still produce are the ones that are about the
/// anchor itself rather than about the file — `AnchorTooShort`,
/// `AnchorNotLiteral` — plus the bounds, which are about the request.
///
/// Deterministic: same subject, same anchor, same options, same report, on
/// every platform.
pub fn locate_anchor(
    subject: &str,
    anchor: &str,
    options: &crate::intent::MutationOptions,
    limits: &codevalanche_text_core::TextLimits,
) -> crate::error::WorkspaceResult<RelocateReport> {
    if subject.len() > options.max_file_bytes {
        return Err(WorkspaceError::limit_exceeded(format!(
            "the subject is {} bytes and this batch allows {}",
            subject.len(),
            options.max_file_bytes
        )));
    }
    check_anchor_shape(anchor, options)?;
    let index = LineIndex::build(subject, limits).map_err(|error| from_text(&error))?;

    // Rung 1: byte-exact. It runs unconditionally, whatever the tolerance,
    // because `exact_count` is what proves a relaxation was allowed to happen.
    let (exact_spans, exact_count) = exact_occurrences(subject, anchor, limits)?;
    if exact_count > 1 {
        let candidates = exact_spans
            .iter()
            .map(|span| found_at(&index, *span, AnchorResolution::Exact))
            .collect();
        return Ok(RelocateReport {
            best: None,
            candidates,
            exact_count,
            tolerance_used: AnchorTolerance::Exact,
        });
    }
    if let Some(&span) = exact_spans.first() {
        // Reachable only with `exact_count == 1`: the branch above took every
        // larger count, and an empty vector has no first element.
        let single = found_at(&index, span, AnchorResolution::Exact);
        return Ok(RelocateReport {
            best: Some(single),
            candidates: vec![single],
            exact_count,
            tolerance_used: AnchorTolerance::Exact,
        });
    }
    if matches!(options.anchor_tolerance, AnchorTolerance::Exact) {
        return Ok(empty_report(AnchorTolerance::Exact));
    }

    // Rung 2: whole lines compared by indent-tolerant key. Line-shaped by
    // necessity — indentation is a property of a line, so a fragment of a line
    // has no indentation to forgive and falls through to rung 3.
    let subject_lines = split_lines(subject);
    let anchor_lines = split_lines(anchor);
    let swallow_terminator = anchor.ends_with('\n');
    let starts = matching_windows(
        &indent_keys(&subject_lines),
        &indent_keys(&anchor_lines),
        MAX_REPORTED_OCCURRENCES,
    );
    if !starts.is_empty() {
        let candidates: Vec<AnchorMatch> = starts
            .iter()
            .filter_map(|&start| {
                window_span(&index, start, anchor_lines.len(), swallow_terminator)
                    .map(|span| found_at(&index, span, AnchorResolution::Indentation))
            })
            .collect();
        let best = if candidates.len() == 1 { candidates.first().copied() } else { None };
        return Ok(RelocateReport {
            best,
            candidates,
            exact_count: 0,
            tolerance_used: AnchorTolerance::Indentation,
        });
    }
    if !matches!(options.anchor_tolerance, AnchorTolerance::Similarity) {
        return Ok(empty_report(AnchorTolerance::Indentation));
    }

    // Rung 3: similarity. Note that no candidate here can be a key-for-key
    // match — rung 2 just proved there is none — so every answer from this
    // rung is genuinely fuzzy and is labelled as such.
    let ranked = locate_block(
        &subject_lines,
        &anchor_lines,
        &RelocationOptions {
            min_score: checked_min_score(options.min_relocation_score)?,
            max_candidates: MAX_REPORTED_OCCURRENCES,
            normalize: NormalizeOptions::INDENT_TOLERANT,
        },
    );
    let candidates: Vec<AnchorMatch> = ranked
        .iter()
        .filter_map(|candidate| {
            let span = window_span(&index, candidate.line, anchor_lines.len(), swallow_terminator)?;
            let resolution = AnchorResolution::Relocated {
                score_permille: score_to_permille(candidate.score),
                line: candidate.line + 1,
            };
            Some(found_at(&index, span, resolution))
        })
        .collect();
    // A tie is defined in permille, not in f64: two candidates that round to
    // the same permille are indistinguishable in the receipt, so preferring one
    // of them would be a choice the receipt cannot show. Anything the receipt
    // can show a reviewer, the kernel is allowed to decide.
    let tied = matches!(
        (ranked.first(), ranked.get(1)),
        (Some(top), Some(next)) if score_to_permille(top.score) == score_to_permille(next.score)
    );
    let best = if tied { None } else { candidates.first().copied() };
    Ok(RelocateReport {
        best,
        candidates,
        exact_count: 0,
        tolerance_used: AnchorTolerance::Similarity,
    })
}

/// Resolves an anchor to the one place an edit may be applied, or refuses with
/// the evidence.
///
/// `expect_occurrences` is an assertion about **byte-exact** occurrences —
/// the only count a caller could have arrived at by reading the file — and a
/// count that does not match is a refusal naming both numbers, never a silent
/// adjustment. Two consequences are deliberate:
///
/// * `Some(1)` disables relocation in practice. A relocation happens only when
///   the exact count is zero, which fails the assertion. A caller that swears
///   the anchor is there exactly once and is wrong should be told so, not
///   quietly moved somewhere else.
/// * `Some(n)` above one asserts that the anchor repeats. The assertion can
///   pass and this function still refuses, because knowing there are three
///   copies does not say which one the edit meant. Replacing all of them is a
///   composition the caller writes over [`describe_occurrences`], not a
///   guess made here.
pub fn resolve_unique(
    subject: &str,
    anchor: &str,
    path: &str,
    expect_occurrences: Option<usize>,
    options: &crate::intent::MutationOptions,
    limits: &codevalanche_text_core::TextLimits,
) -> crate::error::WorkspaceResult<AnchorMatch> {
    let report =
        locate_anchor(subject, anchor, options, limits).map_err(|error| error.with_path(path))?;

    if let Some(expected) = expect_occurrences {
        if expected != report.exact_count {
            return Err(count_mismatch(path, expected, &report));
        }
    }

    if let Some(found) = report.best {
        return Ok(found);
    }
    if report.candidates.is_empty() {
        return Err(WorkspaceError::anchor_not_found(path, not_found_detail(&report, options)));
    }
    Err(ambiguous(path, &report))
}

/// The 1-based lines where the anchor occurs byte-exactly, at most ten.
///
/// Answers with an empty list rather than an error, deliberately: its only job
/// is to fill in the sentence a refusal renders, and a refusal that cannot be
/// rendered because rendering it failed is a worse outcome than a refusal with
/// no line numbers in it.
///
/// Repeats are kept. Two occurrences on one line are two occurrences, and
/// deduplicating would make the list disagree with the count printed next to
/// it.
pub fn describe_occurrences(
    subject: &str,
    anchor: &str,
    limits: &codevalanche_text_core::TextLimits,
) -> Vec<usize> {
    let options =
        SearchOptions { max_matches: MAX_REPORTED_OCCURRENCES, ..SearchOptions::default() };
    let Ok(scan) = find_all_with(subject, anchor, &options, limits) else {
        return Vec::new();
    };
    if scan.matches.is_empty() {
        return Vec::new();
    }
    // The scan already admitted the subject through `limits.check_document`,
    // so there is nothing left for a checked build to refuse.
    let index = LineIndex::build_unchecked(subject);
    scan.matches.iter().map(|found| line_of(&index, found.span.start)).collect()
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

/// Refuses an anchor that cannot honestly be searched for, before any search
/// runs.
///
/// Order matters: length first, because that is the cheapest and the most
/// common caller mistake, and because a two-character anchor that happens to be
/// whitespace should be reported as the length problem it is.
fn check_anchor_shape(anchor: &str, options: &MutationOptions) -> WorkspaceResult<()> {
    if anchor.len() < options.min_anchor_bytes {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::AnchorTooShort,
            format!(
                "the anchor is {} bytes and this batch requires at least {}; \
                 a shorter anchor is essentially never unique",
                anchor.len(),
                options.min_anchor_bytes
            ),
        ));
    }
    if anchor.trim().is_empty() {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::AnchorNotLiteral,
            "the anchor is entirely whitespace; it addresses no code and would match \
             wherever the kernel happened to look first",
        ));
    }
    if anchor.contains(ELLIPSIS) {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::AnchorNotLiteral,
            "the anchor contains an ellipsis character (U+2026); that is an elision of the \
             file, not text that is in it",
        ));
    }
    if split_lines(anchor).iter().any(|line| line.trim() == ELISION_LINE) {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::AnchorNotLiteral,
            format!(
                "the anchor has a line that is nothing but {ELISION_LINE:?}; that is an elision \
                 of the file, not text that is in it"
            ),
        ));
    }
    Ok(())
}

/// Validates the relocation threshold at the moment rung 3 would use it.
///
/// Checked here rather than at entry so a caller that never asks for similarity
/// is never refused over a field it did not use. A NaN threshold is the one
/// that matters: every `score >= NaN` comparison is false, so an unvalidated
/// NaN silently reports "nothing was similar enough" for every input forever.
fn checked_min_score(score: f64) -> WorkspaceResult<f64> {
    if !score.is_finite() || !(0.0..=1.0).contains(&score) {
        return Err(WorkspaceError::limit_exceeded(format!(
            "minRelocationScore must be a finite fraction in 0.0..=1.0; got {score}"
        )));
    }
    Ok(score)
}

// ---------------------------------------------------------------------------
// Rungs
// ---------------------------------------------------------------------------

/// The first ten byte-exact occurrences and the true total.
///
/// Two bounded scans rather than one unbounded one: the first collects the
/// spans a report can carry, and the second runs only when that cap was hit and
/// answers the count without materializing a match per occurrence. Reporting a
/// capped number as if it were the total is how a refusal ends up telling a
/// user "matches 10 times" about a file with four thousand.
fn exact_occurrences(
    subject: &str,
    anchor: &str,
    limits: &TextLimits,
) -> WorkspaceResult<(Vec<ByteSpan>, usize)> {
    let options =
        SearchOptions { max_matches: MAX_REPORTED_OCCURRENCES, ..SearchOptions::default() };
    let scan = find_all_with(subject, anchor, &options, limits).map_err(|e| from_text(&e))?;
    let spans: Vec<ByteSpan> = scan.matches.iter().map(|found| found.span).collect();
    let total = if scan.is_complete() {
        spans.len()
    } else {
        count_occurrences(subject, anchor, limits).map_err(|e| from_text(&e))?
    };
    Ok((spans, total))
}

/// Indent-tolerant comparison keys, one per line.
fn indent_keys(lines: &[&str]) -> Vec<String> {
    lines.iter().map(|line| normalize_line(line, &NormalizeOptions::INDENT_TOLERANT)).collect()
}

/// Every window of `haystack` whose keys equal `needle`, at most `max`, by
/// ascending start line.
///
/// Windows may overlap. A needle of two identical lines against three identical
/// lines is genuinely ambiguous, and resuming past the first window — which is
/// what a non-overlapping scan does — would hide the second and let the edit
/// through.
fn matching_windows(haystack: &[String], needle: &[String], max: usize) -> Vec<usize> {
    if needle.is_empty() || needle.len() > haystack.len() || max == 0 {
        return Vec::new();
    }
    let mut starts = Vec::new();
    for (start, window) in haystack.windows(needle.len()).enumerate() {
        if window == needle {
            starts.push(start);
            if starts.len() == max {
                break;
            }
        }
    }
    starts
}

/// The byte span of `line_count` whole lines starting at `start_line`.
///
/// `swallow_terminator` follows the anchor: an anchor ending in a newline is
/// replacing the line break too, and a span that stopped short of it would weld
/// the replacement onto the following line the moment the replacement also
/// ended in a newline.
fn window_span(
    index: &LineIndex,
    start_line: usize,
    line_count: usize,
    swallow_terminator: bool,
) -> Option<ByteSpan> {
    if line_count == 0 {
        return None;
    }
    let start = index.line_start(start_line).ok()?;
    let end = if swallow_terminator {
        index.span_of_lines(LineSpan::new(start_line, start_line + line_count)).ok()?.end
    } else {
        index.line_end(start_line + line_count - 1).ok()?
    };
    Some(ByteSpan::new(start, end))
}

// ---------------------------------------------------------------------------
// Shaping the answer
// ---------------------------------------------------------------------------

/// A found span with its 1-based line filled in.
fn found_at(index: &LineIndex, span: ByteSpan, resolution: AnchorResolution) -> AnchorMatch {
    AnchorMatch { span, resolution, line: line_of(index, span.start) }
}

/// The 1-based line an offset sits on.
///
/// Falls back to line 1 instead of unwrapping: every offset here came out of
/// the subject the index was built from, so the error is unreachable, and a
/// kernel that panics on an unreachable case has converted a report into an
/// aborted batch.
fn line_of(index: &LineIndex, offset: usize) -> usize {
    index.line_at(offset).map_or(1, |line| line + 1)
}

/// A report that found nothing at `tolerance`.
fn empty_report(tolerance: AnchorTolerance) -> RelocateReport {
    RelocateReport { best: None, candidates: Vec::new(), exact_count: 0, tolerance_used: tolerance }
}

/// Converts a similarity score to the integer the receipt carries.
///
/// Rounding is half away from zero (`f64::round`), so `0.7235` becomes `724`,
/// and the result is clamped into `0..=1000` before the cast so a caller that
/// managed to produce a NaN or an out-of-range score cannot mint a nonsense
/// permille. Integers because a float in a hashed receipt is a portability
/// hazard: the same plan would hash differently the day a formatter decides
/// `0.9330000000000001` prints as `0.933`.
fn score_to_permille(score: f64) -> u16 {
    if !score.is_finite() || score <= 0.0 {
        return 0;
    }
    let scaled = (score * 1000.0).round();
    if scaled >= 1000.0 {
        1000
    } else {
        scaled as u16
    }
}

/// The permille the top two similarity candidates agreed on, for the tie
/// message. Zero when the resolution is not a relocation, which the tie branch
/// cannot reach.
fn tie_permille(report: &RelocateReport) -> u16 {
    match report.candidates.first().map(|found| found.resolution) {
        Some(AnchorResolution::Relocated { score_permille, .. }) => score_permille,
        _ => 0,
    }
}

/// "3 places", or "at least 10 places" when the list hit its cap.
fn count_phrase(found: usize) -> String {
    if found >= MAX_REPORTED_OCCURRENCES {
        format!("at least {found} places")
    } else {
        format!("{found} places")
    }
}

/// The refusal for an ambiguous rung, phrased for the rung that was ambiguous.
///
/// The exact rung reports its true total, which may exceed the ten line numbers
/// attached. The relaxed rungs report what they collected, hedged, because they
/// stop counting at the cap.
fn ambiguous(path: &str, report: &RelocateReport) -> WorkspaceError {
    let lines: Vec<usize> = report.candidates.iter().map(|found| found.line).collect();
    match report.tolerance_used {
        AnchorTolerance::Exact => WorkspaceError::anchor_ambiguous(path, report.exact_count, lines),
        AnchorTolerance::Indentation => WorkspaceError::new(
            WorkspaceErrorCode::AnchorAmbiguous,
            format!(
                "the anchor matches {} once indentation is ignored; it must resolve to exactly \
                 one, and a looser search finding one answer would not make the others stop \
                 existing",
                count_phrase(report.candidates.len())
            ),
        )
        .with_path(path)
        .with_occurrences(lines),
        AnchorTolerance::Similarity => WorkspaceError::new(
            WorkspaceErrorCode::AnchorAmbiguous,
            format!(
                "the two best relocation candidates both score {} per mille; nothing in the \
                 text says which one the edit meant",
                tie_permille(report)
            ),
        )
        .with_path(path)
        .with_occurrences(lines),
    }
}

/// The refusal for a rung that found nothing, naming what was tried so the
/// caller can tell "your anchor is wrong" from "you did not permit relocation".
fn not_found_detail(report: &RelocateReport, options: &MutationOptions) -> String {
    match report.tolerance_used {
        AnchorTolerance::Exact => {
            "the anchor does not occur; this batch permits byte-exact matching only".to_owned()
        }
        AnchorTolerance::Indentation => {
            "the anchor does not occur, byte-exactly or with its indentation ignored".to_owned()
        }
        AnchorTolerance::Similarity => format!(
            "the anchor does not occur byte-exactly or with its indentation ignored, and no \
             block scored the {} per mille this batch requires",
            score_to_permille(options.min_relocation_score)
        ),
    }
}

/// The refusal for a caller whose occurrence count does not match the file.
///
/// Two codes, because two different sentences have to reach the user: nothing
/// is there at all, or something is there and it is not the number you said.
/// Both name both numbers, so the caller can see which of the two of you is
/// looking at a different file.
fn count_mismatch(path: &str, expected: usize, report: &RelocateReport) -> WorkspaceError {
    if report.exact_count == 0 {
        return WorkspaceError::anchor_not_found(
            path,
            format!(
                "the caller expected {expected} exact occurrences of the anchor; it does not \
                 occur at all"
            ),
        );
    }
    // Reachable only from the exact rung, so these lines are exact-match lines.
    let lines: Vec<usize> = report.candidates.iter().map(|found| found.line).collect();
    WorkspaceError::new(
        WorkspaceErrorCode::AnchorAmbiguous,
        format!(
            "the caller expected {expected} exact occurrences of the anchor; the file has {}",
            report.exact_count
        ),
    )
    .with_path(path)
    .with_occurrences(lines)
}

/// Wraps a text-kernel refusal without a path, which the caller attaches.
fn from_text(error: &codevalanche_text_core::TextError) -> WorkspaceError {
    WorkspaceError::from_text(error, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: TextLimits = TextLimits::DEFAULT;

    fn options(tolerance: AnchorTolerance) -> MutationOptions {
        MutationOptions { anchor_tolerance: tolerance, ..MutationOptions::DEFAULT }
    }

    /// A fixture file, not a policy: these paths name nothing in the product.
    const FIXTURE_PATH: &str = "fixture/subject.txt";

    fn resolve(
        subject: &str,
        anchor: &str,
        tolerance: AnchorTolerance,
    ) -> WorkspaceResult<AnchorMatch> {
        resolve_unique(subject, anchor, FIXTURE_PATH, None, &options(tolerance), &LIMITS)
    }

    // -- rung 1 -------------------------------------------------------------

    #[test]
    fn an_exact_single_match_answers_at_the_first_rung() {
        let subject = "alpha\nbeta\ngamma\n";
        let report = locate_anchor(subject, "beta", &options(AnchorTolerance::Similarity), &LIMITS)
            .expect("report");
        let best = report.best.expect("one answer");
        assert_eq!(best.resolution, AnchorResolution::Exact);
        assert_eq!(best.line, 2);
        assert_eq!(best.span.slice(subject), Some("beta"));
        assert_eq!(report.exact_count, 1);
        assert_eq!(report.tolerance_used, AnchorTolerance::Exact);
        assert_eq!(report.candidates.len(), 1);
    }

    #[test]
    fn an_exact_match_span_is_the_matched_bytes_not_the_line() {
        let subject = "let total = one + two;\n";
        let found = resolve(subject, "one + two", AnchorTolerance::Exact).expect("match");
        assert_eq!(found.span, ByteSpan::new(12, 21));
        assert_eq!(found.span.slice(subject), Some("one + two"));
    }

    #[test]
    fn two_exact_matches_are_refused_with_their_line_numbers() {
        let subject = "one\nneedle\nthree\nneedle\nfive\n";
        let error = resolve(subject, "needle", AnchorTolerance::Exact).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert_eq!(error.occurrences, vec![2, 4]);
        assert_eq!(error.path.as_deref(), Some(FIXTURE_PATH));
        assert!(error.detail.contains('2'), "detail names the count: {}", error.detail);
    }

    #[test]
    fn an_ambiguous_rung_does_not_descend_to_a_looser_one() {
        // Two exact homes plus a reformatted third. Similarity is permitted and
        // would happily rank one of them; the ladder must stop anyway.
        let subject = "\
fn a() {
    let value = compute();
}
fn b() {
    let value = compute();
}
fn c() {
    let  value  =  compute( );
}
";
        let report = locate_anchor(
            subject,
            "    let value = compute();",
            &options(AnchorTolerance::Similarity),
            &LIMITS,
        )
        .expect("report");
        assert_eq!(report.tolerance_used, AnchorTolerance::Exact);
        assert_eq!(report.exact_count, 2);
        assert!(report.best.is_none(), "an ambiguous rung has no answer");
        assert_eq!(report.candidates.len(), 2);
    }

    #[test]
    fn more_than_ten_exact_matches_report_the_true_total_with_ten_lines() {
        let subject = "hit\n".repeat(25);
        let error = resolve(&subject, "hit", AnchorTolerance::Exact).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert_eq!(error.occurrences.len(), MAX_REPORTED_OCCURRENCES);
        assert!(error.detail.contains("25"), "true total, not the cap: {}", error.detail);
    }

    #[test]
    fn an_anchor_longer_than_the_subject_is_not_found() {
        let error = resolve(
            "short\n",
            "a much longer anchor than the file has\n",
            AnchorTolerance::Similarity,
        )
        .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotFound);
    }

    // -- rung 2 -------------------------------------------------------------

    /// A space-indented body against a tab-indented anchor. The indent has to
    /// differ in *kind* or grow, not shrink: a subject indented more deeply
    /// than the anchor still contains the anchor byte-for-byte, and rung 1
    /// would answer before rung 2 ever ran.
    const REINDENT_SUBJECT: &str = "fn main() {\n    let value = compute();\n}\n";
    const REINDENT_ANCHOR: &str = "\t\tlet value = compute();";

    #[test]
    fn the_indentation_rung_finds_a_reindented_anchor() {
        let found = resolve(REINDENT_SUBJECT, REINDENT_ANCHOR, AnchorTolerance::Indentation)
            .expect("match");
        assert_eq!(found.resolution, AnchorResolution::Indentation);
        assert_eq!(found.line, 2);
        // The whole line, the subject's own indentation included:
        // `reindent_block` is what puts the replacement back at this level.
        assert_eq!(found.span.slice(REINDENT_SUBJECT), Some("    let value = compute();"));
    }

    #[test]
    fn the_indentation_rung_also_forgives_a_lost_indent() {
        let subject = "class C:\ndef method(self):\n    pass\n";
        let found =
            resolve(subject, "    def method(self):", AnchorTolerance::Indentation).expect("match");
        assert_eq!(found.resolution, AnchorResolution::Indentation);
        assert_eq!(found.span.slice(subject), Some("def method(self):"));
    }

    #[test]
    fn a_multi_line_reindented_anchor_spans_every_matched_line() {
        let subject = "outer {\n    if (x) {\n        go();\n    }\n}\n";
        let found = resolve(subject, "if (x) {\n    go();\n}", AnchorTolerance::Indentation)
            .expect("match");
        assert_eq!(found.line, 2);
        assert_eq!(
            found.span.slice(subject),
            Some("    if (x) {\n        go();\n    }"),
            "the span stops at the last line's content"
        );
    }

    #[test]
    fn the_span_swallows_the_terminator_when_the_anchor_ends_with_one() {
        let subject = "outer {\n    if (x) {\n        go();\n    }\n}\n";
        let found = resolve(subject, "if (x) {\n    go();\n}\n", AnchorTolerance::Indentation)
            .expect("match");
        assert_eq!(
            found.span.slice(subject),
            Some("    if (x) {\n        go();\n    }\n"),
            "a newline-terminated anchor replaces the line break too"
        );
    }

    #[test]
    fn two_reindented_matches_are_refused_at_the_indentation_rung() {
        let subject = "a {\n  hit();\n}\nb {\n      hit();\n}\n";
        let error =
            resolve(subject, "\thit();", AnchorTolerance::Indentation).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert_eq!(error.occurrences, vec![2, 5]);
        assert!(error.detail.contains("indentation"), "detail: {}", error.detail);
    }

    #[test]
    fn overlapping_line_windows_are_both_reported() {
        let subject = "  x();\n  x();\n  x();\n";
        let report =
            locate_anchor(subject, "x();\nx();", &options(AnchorTolerance::Indentation), &LIMITS)
                .expect("report");
        assert_eq!(report.candidates.len(), 2, "windows at lines 1 and 2 overlap and both count");
        assert!(report.best.is_none());
    }

    // -- rung 3 -------------------------------------------------------------

    #[test]
    fn the_similarity_rung_relocates_a_reformatted_block() {
        let subject = "\
fn header() {}

fn body() {
    let total = first + secondary;
    let scaled = total * factors;
}
";
        let anchor = "let total = first + second;\nlet scaled = total * factor;";
        let found = resolve(subject, anchor, AnchorTolerance::Similarity).expect("relocated");
        let AnchorResolution::Relocated { score_permille, line } = found.resolution else {
            panic!("expected a relocation, got {:?}", found.resolution);
        };
        assert_eq!(line, 4);
        assert_eq!(found.line, 4);
        assert!(score_permille > 720, "score should clear the threshold: {score_permille}");
        assert!(score_permille <= 1000);
        assert_eq!(
            found.span.slice(subject),
            Some("    let total = first + secondary;\n    let scaled = total * factors;")
        );
    }

    #[test]
    fn a_similarity_tie_is_refused_rather_than_ranked() {
        let subject = "\
fn a() {
    let value = compute(alpha);
}
fn b() {
    let value = compute(alpha);
}
";
        // Not exact and not indent-equal (`alpha` vs `alpine`), and both copies
        // drift by exactly the same amount.
        let error = resolve(subject, "let value = compute(alpine);", AnchorTolerance::Similarity)
            .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert_eq!(error.occurrences, vec![2, 5]);
        assert!(error.detail.contains("per mille"), "detail: {}", error.detail);
    }

    #[test]
    fn a_clear_winner_beats_a_worse_candidate_instead_of_tying() {
        let subject = "\
fn a() {
    let value = compute(alpina);
}
fn b() {
    let value = somethingelse(zzz);
}
";
        let found = resolve(subject, "let value = compute(alpine);", AnchorTolerance::Similarity)
            .expect("relocated");
        assert_eq!(found.line, 2);
    }

    #[test]
    fn nothing_below_the_threshold_is_returned() {
        let subject = "fn a() {\n    completely different content here;\n}\n";
        let error = resolve(subject, "let value = compute(alpine);", AnchorTolerance::Similarity)
            .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotFound);
        assert!(error.detail.contains("per mille"), "detail names the threshold: {}", error.detail);
    }

    #[test]
    fn an_unusable_relocation_threshold_is_refused_when_the_rung_runs() {
        let subject = "fn a() {\n    let value = compute(alpina);\n}\n";
        let anchor = "let value = compute(alpine);";
        let mut broken = options(AnchorTolerance::Similarity);
        broken.min_relocation_score = f64::NAN;
        let error = resolve_unique(subject, anchor, FIXTURE_PATH, None, &broken, &LIMITS)
            .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::LimitExceeded);
        assert!(error.detail.contains("minRelocationScore"), "detail: {}", error.detail);

        broken.min_relocation_score = 1.5;
        let error = resolve_unique(subject, anchor, FIXTURE_PATH, None, &broken, &LIMITS)
            .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::LimitExceeded);
    }

    #[test]
    fn an_unusable_threshold_is_ignored_when_the_rung_never_runs() {
        let mut odd = options(AnchorTolerance::Similarity);
        odd.min_relocation_score = f64::NAN;
        let found = resolve_unique("alpha\nbeta\n", "beta", FIXTURE_PATH, None, &odd, &LIMITS)
            .expect("the exact rung answered before the threshold mattered");
        assert_eq!(found.resolution, AnchorResolution::Exact);
    }

    // -- the ladder refuses what the next rung would accept -----------------

    #[test]
    fn exact_tolerance_refuses_what_the_indentation_rung_would_accept() {
        let error = resolve(REINDENT_SUBJECT, REINDENT_ANCHOR, AnchorTolerance::Exact)
            .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotFound);
        assert!(error.detail.contains("byte-exact"), "detail: {}", error.detail);
        assert!(resolve(REINDENT_SUBJECT, REINDENT_ANCHOR, AnchorTolerance::Indentation).is_ok());
    }

    #[test]
    fn indentation_tolerance_refuses_what_the_similarity_rung_would_accept() {
        let subject = "fn body() {\n    let total = first + secondary;\n}\n";
        let anchor = "let total = first + second;";
        let error = resolve(subject, anchor, AnchorTolerance::Indentation).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotFound);
        assert!(resolve(subject, anchor, AnchorTolerance::Similarity).is_ok());
    }

    #[test]
    fn the_report_names_the_loosest_rung_it_reached() {
        let subject = "nothing like it here\n";
        for (tolerance, expected) in [
            (AnchorTolerance::Exact, AnchorTolerance::Exact),
            (AnchorTolerance::Indentation, AnchorTolerance::Indentation),
            (AnchorTolerance::Similarity, AnchorTolerance::Similarity),
        ] {
            let report = locate_anchor(subject, "absent anchor", &options(tolerance), &LIMITS)
                .expect("report");
            assert_eq!(report.tolerance_used, expected);
            assert!(report.best.is_none());
            assert!(report.candidates.is_empty());
        }
    }

    // -- anchor shape gates -------------------------------------------------

    #[test]
    fn an_anchor_below_the_minimum_length_is_refused_before_any_search() {
        // The anchor occurs twice, so a search would have said "ambiguous".
        let subject = "ab\nab\n";
        let error = resolve(subject, "ab", AnchorTolerance::Exact).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorTooShort);
        assert!(error.detail.contains('3'), "detail names the minimum: {}", error.detail);
        assert_eq!(error.path.as_deref(), Some(FIXTURE_PATH));
    }

    #[test]
    fn the_minimum_length_boundary_is_inclusive() {
        let subject = "xyz here\n";
        assert!(resolve(subject, "xyz", AnchorTolerance::Exact).is_ok(), "3 bytes is allowed");
        let mut strict = options(AnchorTolerance::Exact);
        strict.min_anchor_bytes = 4;
        let error = resolve_unique(subject, "xyz", FIXTURE_PATH, None, &strict, &LIMITS)
            .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorTooShort);
    }

    #[test]
    fn a_whitespace_only_anchor_is_not_literal() {
        let subject = "a\n   \n  \nb\n";
        for anchor in ["   ", "\n\n\n", " \t \n  "] {
            let error = resolve(subject, anchor, AnchorTolerance::Similarity).expect_err("refusal");
            assert_eq!(
                error.code,
                WorkspaceErrorCode::AnchorNotLiteral,
                "whitespace anchor {anchor:?}"
            );
        }
    }

    #[test]
    fn an_anchor_carrying_an_elision_is_refused() {
        let subject = "fn a() {\n    body();\n}\n";
        let unicode = "fn a() {\n\u{2026}\n}";
        let error = resolve(subject, unicode, AnchorTolerance::Similarity).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotLiteral);
        assert!(error.detail.contains("U+2026"), "detail: {}", error.detail);

        let ascii = "fn a() {\n    ...\n}";
        let error = resolve(subject, ascii, AnchorTolerance::Similarity).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotLiteral);
    }

    #[test]
    fn an_ellipsis_inside_a_line_is_left_alone() {
        // Spread, ranges and paths all carry three dots and are real code.
        let subject = "fn f(...args) {\n    let r = 0...9;\n}\n";
        assert!(resolve(subject, "fn f(...args)", AnchorTolerance::Exact).is_ok());
        assert!(resolve(subject, "let r = 0...9;", AnchorTolerance::Exact).is_ok());
    }

    // -- expect_occurrences -------------------------------------------------

    #[test]
    fn expect_occurrences_mismatch_names_both_numbers() {
        let subject = "one\nneedle\nthree\n";
        let error = resolve_unique(
            subject,
            "needle",
            FIXTURE_PATH,
            Some(2),
            &options(AnchorTolerance::Exact),
            &LIMITS,
        )
        .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert!(error.detail.contains('2'), "detail: {}", error.detail);
        assert!(error.detail.contains('1'), "detail: {}", error.detail);
        assert_eq!(error.occurrences, vec![2]);
    }

    #[test]
    fn expecting_an_anchor_that_is_absent_says_so() {
        let error = resolve_unique(
            "nothing here\n",
            "needle",
            FIXTURE_PATH,
            Some(1),
            &options(AnchorTolerance::Exact),
            &LIMITS,
        )
        .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotFound);
        assert!(error.detail.contains("does not occur"), "detail: {}", error.detail);
    }

    #[test]
    fn a_matching_count_above_one_is_still_not_a_unique_answer() {
        let subject = "needle\nx\nneedle\n";
        let error = resolve_unique(
            subject,
            "needle",
            FIXTURE_PATH,
            Some(2),
            &options(AnchorTolerance::Exact),
            &LIMITS,
        )
        .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert_eq!(error.occurrences, vec![1, 3]);
    }

    #[test]
    fn asserting_one_exact_occurrence_forbids_relocation() {
        let subject = REINDENT_SUBJECT;
        let anchor = REINDENT_ANCHOR;
        // Without the assertion the indentation rung answers.
        assert!(resolve(subject, anchor, AnchorTolerance::Indentation).is_ok());
        let error = resolve_unique(
            subject,
            anchor,
            FIXTURE_PATH,
            Some(1),
            &options(AnchorTolerance::Indentation),
            &LIMITS,
        )
        .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotFound);
        assert!(error.detail.contains('1'), "detail names the expectation: {}", error.detail);
    }

    #[test]
    fn a_correct_expectation_of_one_is_accepted() {
        let found = resolve_unique(
            "alpha\nbeta\n",
            "beta",
            FIXTURE_PATH,
            Some(1),
            &options(AnchorTolerance::Exact),
            &LIMITS,
        )
        .expect("match");
        assert_eq!(found.line, 2);
    }

    // -- Unicode ------------------------------------------------------------

    #[test]
    fn unicode_anchors_resolve_on_character_boundaries() {
        let subject = "let café = \"résumé\";\nlet naïve = 'ré';\nlet emoji = \"🙂🙃\";\n";
        let found = resolve(subject, "let naïve = 'ré';", AnchorTolerance::Exact).expect("match");
        assert_eq!(found.line, 2);
        assert_eq!(found.span.slice(subject), Some("let naïve = 'ré';"));

        let found = resolve(subject, "\"🙂🙃\"", AnchorTolerance::Exact).expect("match");
        assert_eq!(found.line, 3);
        assert_eq!(found.span.slice(subject), Some("\"🙂🙃\""));
    }

    #[test]
    fn a_unicode_anchor_relocates_across_indentation() {
        let subject = "fn f() {\n\t\tlet café = \"résumé\";\n}\n";
        let found = resolve(subject, "    let café = \"résumé\";", AnchorTolerance::Indentation)
            .expect("match");
        assert_eq!(found.resolution, AnchorResolution::Indentation);
        assert_eq!(found.span.slice(subject), Some("\t\tlet café = \"résumé\";"));
    }

    #[test]
    fn unicode_whitespace_counts_as_whitespace_for_the_literal_gate() {
        // U+00A0 no-break space and U+3000 ideographic space are whitespace,
        // so an anchor made of them addresses nothing.
        let error =
            resolve("body\n", "\u{a0}\u{3000}\u{a0}", AnchorTolerance::Exact).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotLiteral);
    }

    // -- bounds -------------------------------------------------------------

    fn wide_subject(lines: usize) -> String {
        let mut text = String::with_capacity(lines * 12);
        for line in 0..lines {
            text.push_str(&format!("row {line:05};\n"));
        }
        text
    }

    #[test]
    fn a_five_thousand_line_subject_stays_inside_its_bounds() {
        let subject = wide_subject(5000);
        let found = resolve(&subject, "row 04321;", AnchorTolerance::Exact).expect("match");
        assert_eq!(found.line, 4322, "0-based row 4321 is the 4322nd line");
        assert_eq!(found.span.slice(&subject), Some("row 04321;"));

        // The looser rungs walk the same document without leaving it.
        let relocated = resolve(&subject, "  row 04321;  ", AnchorTolerance::Indentation)
            .expect("re-indented match");
        assert_eq!(relocated.line, 4322);

        let fuzzy =
            resolve(&subject, "row 04321!", AnchorTolerance::Similarity).expect("relocated match");
        assert_eq!(fuzzy.line, 4322);
    }

    #[test]
    fn a_subject_past_the_batch_file_bound_is_refused() {
        let subject = wide_subject(200);
        let mut small = options(AnchorTolerance::Exact);
        small.max_file_bytes = 64;
        let error = resolve_unique(&subject, "row 00003;", FIXTURE_PATH, None, &small, &LIMITS)
            .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::LimitExceeded);
        assert_eq!(error.path.as_deref(), Some(FIXTURE_PATH));
        assert!(error.detail.contains("64"), "detail names the bound: {}", error.detail);
    }

    #[test]
    fn a_document_past_the_text_limits_is_refused_as_a_text_kernel_error() {
        let subject = wide_subject(5000);
        let error = resolve_unique(
            &subject,
            "row 00003;",
            FIXTURE_PATH,
            None,
            &options(AnchorTolerance::Exact),
            &TextLimits::TINY,
        )
        .expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::TextKernel);
        assert_eq!(error.upstream.as_deref(), Some("limit_exceeded"));
        assert_eq!(error.path.as_deref(), Some(FIXTURE_PATH));
    }

    // -- describe_occurrences ------------------------------------------------

    #[test]
    fn describe_occurrences_reports_one_based_lines_capped_at_ten() {
        let subject = "hit\n".repeat(30);
        let lines = describe_occurrences(&subject, "hit", &LIMITS);
        assert_eq!(lines.len(), MAX_REPORTED_OCCURRENCES);
        assert_eq!(lines, (1..=10).collect::<Vec<usize>>());
    }

    #[test]
    fn describe_occurrences_keeps_two_hits_on_one_line() {
        assert_eq!(describe_occurrences("hit hit\nhit\n", "hit", &LIMITS), vec![1, 1, 2]);
    }

    #[test]
    fn describe_occurrences_answers_empty_rather_than_failing() {
        let subject = wide_subject(5000);
        assert!(describe_occurrences(&subject, "row 00003;", &TextLimits::TINY).is_empty());
        assert!(describe_occurrences("body\n", "absent", &LIMITS).is_empty());
        assert!(describe_occurrences("body\n", "", &LIMITS).is_empty());
    }

    // -- wire shape ---------------------------------------------------------

    #[test]
    fn the_report_round_trips_through_camel_case_json() {
        let subject = "fn body() {\n    let total = first + secondary;\n}\n";
        let report = locate_anchor(
            subject,
            "let total = first + second;",
            &options(AnchorTolerance::Similarity),
            &LIMITS,
        )
        .expect("report");
        let json = serde_json::to_string(&report).expect("serialize");
        assert!(json.contains("\"exactCount\""), "{json}");
        assert!(json.contains("\"toleranceUsed\""), "{json}");
        assert!(json.contains("\"relocated\""), "{json}");
        // This assertion caught a real defect and is kept for the same reason it
        // caught it. `AnchorResolution` in `intent.rs` originally carried only
        // `rename_all = "camelCase"`, which renames variants and NOT the fields
        // inside a struct variant, so this one field crossed the wire in snake
        // case while every neighbour was camel. `rename_all_fields` fixed it.
        // serde reports nothing for that mistake -- it fills a default on the
        // way in -- so the spelling is pinned here rather than trusted.
        assert!(json.contains("\"scorePermille\""), "{json}");
        assert!(!json.contains("score_permille"), "{json}");
        let back: RelocateReport = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, report);
    }

    #[test]
    fn score_permille_rounds_half_away_from_zero_and_clamps() {
        assert_eq!(score_to_permille(1.0), 1000);
        assert_eq!(score_to_permille(0.0), 0);
        assert_eq!(score_to_permille(0.7235), 724);
        assert_eq!(score_to_permille(0.7234), 723);
        assert_eq!(score_to_permille(0.0004), 0);
        assert_eq!(score_to_permille(0.0005), 1);
        assert_eq!(score_to_permille(f64::NAN), 0);
        assert_eq!(score_to_permille(f64::INFINITY), 0);
        assert_eq!(score_to_permille(-0.5), 0);
        assert_eq!(score_to_permille(4.0), 1000);
    }

    #[test]
    fn matching_windows_is_bounded_and_ordered() {
        let haystack: Vec<String> = std::iter::repeat_n("x".to_owned(), 40).collect();
        let needle = vec!["x".to_owned()];
        let found = matching_windows(&haystack, &needle, MAX_REPORTED_OCCURRENCES);
        assert_eq!(found.len(), MAX_REPORTED_OCCURRENCES);
        assert_eq!(found, (0..10).collect::<Vec<usize>>());
        assert!(matching_windows(&haystack, &[], 4).is_empty(), "an empty needle matches nothing");
        assert!(
            matching_windows(&needle, &haystack, 4).is_empty(),
            "a needle longer than the haystack"
        );
        assert!(matching_windows(&haystack, &needle, 0).is_empty(), "a zero cap collects nothing");
    }

    #[test]
    fn an_empty_subject_finds_nothing_without_panicking() {
        let error = resolve("", "anchor", AnchorTolerance::Similarity).expect_err("refusal");
        assert_eq!(error.code, WorkspaceErrorCode::AnchorNotFound);
    }

    #[test]
    fn a_subject_with_no_trailing_newline_still_spans_its_last_line() {
        let subject = "alpha\n    beta";
        let found = resolve(subject, "\tbeta", AnchorTolerance::Indentation).expect("match");
        assert_eq!(found.line, 2);
        assert_eq!(found.span.slice(subject), Some("    beta"));
    }
}

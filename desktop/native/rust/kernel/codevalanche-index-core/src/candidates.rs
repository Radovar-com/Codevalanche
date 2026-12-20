//! "Which files contain this?" — the question a search pre-pass actually asks.
//!
//! # Why this is not [`crate::grep`] with a flag
//!
//! Grep collects matches, and collecting matches means capping them: five
//! hundred globally and fifty per file, so that one generated file cannot spend
//! a whole report's budget. Those caps are right for a report a human reads.
//!
//! They are catastrophic for a pre-pass. A caller that only wants the FILE LIST
//! hands that list on as the definitive set worth reading, and a truncated list
//! carries no "there were more" signal with it. Shipped that way, this exact
//! path returned 10 files out of 900 on a corpus with sixty matches each: ten
//! files times fifty matches is five hundred, the global cap, reached inside the
//! first directory. The other 890 files were silently absent from every answer
//! built on top.
//!
//! So the question is asked directly. A file is a candidate the moment its first
//! match is found, the scan of that file stops there, and no match is ever
//! recorded — which removes the caps by removing the thing they cap. It is also
//! strictly less work than grep: no match spans, no line indexing, no preview
//! text, and an early exit on the first hit.
//!
//! # What can still be incomplete, and how it is reported
//!
//! Three things, and they do NOT share one channel, because they do not have
//! one remedy:
//!
//!   * the file-count budget, which bounds a pathological tree, and the pass
//!     byte budget, which bounds total I/O — both set
//!     [`CandidateReport::truncated`]. The pass stopped somewhere it cannot
//!     name, so nothing downstream can repair the answer;
//!   * a NAMED file that could not be read or decoded — one entry in
//!     [`CandidateReport::unscanned`], carrying the path and a machine reason.
//!     The pass knows exactly which file it failed to rule out, so a caller CAN
//!     repair the answer by reading that one file itself;
//!   * anything else, in [`CandidateReport::errors`], which means "incomplete in
//!     a way you cannot enumerate" and is a refusal.
//!
//! That split is the whole point. A single undecodable file used to land in
//! `errors` alongside "a directory could not be listed", and the only caller
//! refused the WHOLE request on a non-empty list — so one latin1 file in a
//! workspace made search return nothing at all for every file in it. The two
//! facts look alike as strings and are opposites as answers: one names the gap,
//! the other says there is a gap of unknown size. A caller that cannot tolerate
//! a partial answer refuses on `truncated` and `errors`. A caller that can
//! knows exactly what it is tolerating, by path. What no caller has to do is
//! guess.

use std::fs;
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};

use codevalanche_text_core::encoding::{decode, DecodeOptions};
use codevalanche_text_core::search::{literal::find_all_with_filter, MatchCase, SearchOptions};
use codevalanche_text_core::TextLimits;

use crate::catalog::Catalog;
use crate::error::{IndexError, IndexErrorCode, IndexResult};
use crate::fold::{is_whole_word, parity_fold_mapped};
use crate::grep::{workspace_path, GrepNeedle};
use crate::limits::IndexLimits;

/// How many leading bytes the binary sniff looks at.
const BINARY_SNIFF_BYTES: usize = 1024;

/// What files a needle appears in.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateReport {
    /// Paths containing at least one match, in catalog order, which is path
    /// order.
    pub paths: Vec<String>,
    /// Files opened and scanned.
    pub files_searched: usize,
    /// Files declined without scanning: binary, unreadable, or undecodable.
    pub files_skipped: usize,
    /// True when a budget stopped the pass before every admitted file had been
    /// scanned. Never set by a match cap, because this pass has none.
    pub truncated: bool,
    /// Files this pass could neither rule in nor rule out, each with the machine
    /// reason it could not.
    ///
    /// Membership here is a positive statement: "this exact path was in scope,
    /// and I did not answer for it." That is what makes it repairable — a caller
    /// can read those files itself, or admit them as candidates, and the answer
    /// becomes complete again. `errors` supports nothing of the kind.
    ///
    /// A binary file is NOT here. It was classified, not failed: policy declined
    /// to search it and every consumer already reports it with its own reason.
    pub unscanned: Vec<CandidateSkip>,
    /// Refusals that cannot be attributed to one named file, as text, bounded so
    /// a broken tree cannot produce a report larger than the tree.
    ///
    /// A non-empty list means the answer is short by an amount nobody can
    /// enumerate. Callers refuse on it.
    pub errors: Vec<String>,
}

/// One file the pass did not answer for, and why.
///
/// `reason` is the stable machine code, never prose: `invalid_utf8` from the
/// text kernel, `read_failed`, `path_invalid`. The human detail stays in the
/// kernel's own error string; what crosses this boundary is something a caller
/// can branch on without parsing English.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateSkip {
    /// The workspace-relative path, spelled exactly as the catalog spells it.
    pub path: String,
    /// The stable machine code for why it was not scanned.
    pub reason: String,
    /// The kernel's own message, for a human reading a log.
    pub detail: String,
}

/// How many refusals a report lists before it stops listing and only counts.
const MAX_REPORTED_ERRORS: usize = 64;

/// Every file under `catalog` that contains `needle`.
///
/// `include` and `exclude` are glob filters applied to the path, matching
/// [`crate::grep`]'s semantics exactly: an exclude beats an include.
pub fn find_candidate_paths(
    root: &Path,
    catalog: &Catalog,
    needle: &GrepNeedle,
    include: &[String],
    exclude: &[String],
    whole_word: bool,
    limits: &IndexLimits,
) -> IndexResult<CandidateReport> {
    find_candidate_paths_while(root, catalog, needle, include, exclude, whole_word, limits, &|| true)
}

/// Like [find_candidate_paths], with a caller-owned cancellation check.
#[allow(clippy::too_many_arguments)]
pub fn find_candidate_paths_while(
    root: &Path,
    catalog: &Catalog,
    needle: &GrepNeedle,
    include: &[String],
    exclude: &[String],
    whole_word: bool,
    limits: &IndexLimits,
    active: &dyn Fn() -> bool,
) -> IndexResult<CandidateReport> {
    if !root.is_dir() {
        return Err(IndexError::new(
            IndexErrorCode::RootMissing,
            "search root does not exist or is not a directory",
        )
        .with_path(root.display().to_string()));
    }

    let matcher = CandidateMatcher::compile(needle, include, exclude, whole_word, limits)?;
    let mut report = CandidateReport::default();
    let mut pass_bytes: u64 = 0;
    // Counted separately from `report.unscanned.len()` because that list is
    // capped. The moment the two disagree the list has stopped being an
    // enumeration, and an unenumerable gap is not repairable by a caller — see
    // the overflow note pushed after the loop.
    let mut unscanned_total: usize = 0;

    for entry in catalog.files() {
        if !active() {
            report.truncated = true;
            break;
        }
        if entry.is_dir || !matcher.admits(&entry.path) {
            continue;
        }
        // Bounded by the catalog's own entry budget rather than a search-specific
        // one: the catalog is already capped at `max_entries` and reports its own
        // truncation, so a second file ceiling here would only add a way to stop
        // early that nothing else knows about.
        if report.files_searched >= limits.max_entries {
            report.truncated = true;
            break;
        }

        // The same three refusals grep makes, for the same reasons, because a
        // pre-pass that admitted a file grep would decline hands the report a
        // candidate the report will not search — and one that declined a file
        // grep admits removes a real match. An unfollowed link is skipped
        // because reading THROUGH it searches content that is not in this
        // workspace; an entry the walk already declined on size is not
        // re-litigated here.
        if entry.is_link
            || entry.content_skipped
            || !limits.indexes_content(entry.identity.size)
        {
            report.files_skipped += 1;
            continue;
        }

        // The confined resolver, shared with grep. A catalog entry that is
        // absolute, rooted, or carries a `..` did not come from this walk, and
        // resolving it would read outside the root.
        let target = match workspace_path(root, &entry.path) {
            Ok(target) => target,
            Err(error) => {
                report.files_skipped += 1;
                unscanned_total += 1;
                push_unscanned(
                    &mut report,
                    &entry.path,
                    error.code.as_str(),
                    error.detail.clone(),
                );
                continue;
            }
        };
        // A catalog is a snapshot, not an upper bound on the open file.
        // Read one byte past the smaller budget to distinguish EOF from a
        // concurrent append. Do not fetch a binary tail just to reject it.
        let allowance = limits.max_indexed_file_bytes.min(
            limits.max_pass_bytes.saturating_sub(pass_bytes),
        );
        let bytes = match read_candidate(&target, allowance, entry.identity.size, active) {
            Ok(bytes) => bytes,
            Err(error) => {
                report.files_skipped += 1;
                unscanned_total += 1;
                push_unscanned(
                    &mut report,
                    &entry.path,
                    IndexErrorCode::ReadFailed.as_str(),
                    error.to_string(),
                );
                continue;
            }
        };

        pass_bytes = pass_bytes.saturating_add(bytes.len() as u64);
        if !active() || limits.check_pass_bytes(pass_bytes).is_err() {
            // Stop AFTER counting this file's bytes, not before: the budget is
            // about what has been read, and this file has been.
            report.truncated = true;
            break;
        }
        if !limits.indexes_content(bytes.len() as u64) {
            report.files_skipped += 1;
            unscanned_total += 1;
            push_unscanned(
                &mut report,
                &entry.path,
                IndexErrorCode::CatalogStale.as_str(),
                "file grew beyond the indexing limit".into(),
            );
            continue;
        }

        let sniff = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
        // The report inventory classifies only an early NUL as binary.
        // Other undecodable files must be named so the report can decide.
        if sniff.contains(&0) {
            report.files_skipped += 1;
            continue;
        }
        let decoded = match decode(&bytes, &DecodeOptions::default(), &TextLimits::DEFAULT) {
            Ok(decoded) => decoded,
            Err(error) => {
                // The decoder refuses invalid UTF-8 rather than guessing, and
                // that is deliberate — `codevalanche-native-protocol`'s
                // `invalid_utf8_is_refused_rather_than_lossily_repaired` exists
                // to keep it that way. What is NOT deliberate is letting one
                // such file end the whole pass. It is named here instead, with
                // its code, and the caller decides.
                report.files_skipped += 1;
                unscanned_total += 1;
                push_unscanned(
                    &mut report,
                    &entry.path,
                    error.code.as_str(),
                    error.detail.clone(),
                );
                continue;
            }
        };

        report.files_searched += 1;
        // The final text authority scans the original UTF-8 subject, not the
        // encoding decoder's LF-normalized representation. Preserve raw CR/CRLF
        // (and BOM) here so the pre-pass never removes an exact literal match.
        let subject = std::str::from_utf8(&bytes).unwrap_or(&decoded.text);
        let outcome = matcher.contains(subject)?;
        if outcome.found {
            report.paths.push(entry.path.clone());
        } else if !outcome.complete {
            // The scan ran out of steps before it could rule this file out. "Not
            // a candidate" is then a guess, and a guess that removes a file from
            // the list is exactly the failure this whole operation exists to
            // prevent — so the file is admitted AND the report says it is
            // incomplete. Over-inclusion costs one wasted read; under-inclusion
            // deletes a result.
            report.paths.push(entry.path.clone());
            report.truncated = true;
            push_error(
                &mut report,
                format!("{}: match scan hit its step budget; admitted unproven", entry.path),
            );
        }
    }

    let unscanned_named = report.unscanned.len();
    if unscanned_total > unscanned_named {
        // Over the cap the list is no longer an enumeration, and a caller cannot
        // over-include what it was never told the name of. That is precisely the
        // unrepairable shape, so it moves to the channel callers refuse on.
        push_error(
            &mut report,
            format!(
                "{unscanned_total} file(s) could not be scanned and only {unscanned_named} \
                 could be named; the unscanned list is no longer complete",
            ),
        );
    }

    Ok(report)
}

fn read_candidate(
    path: &Path,
    allowance: u64,
    expected: u64,
    active: &dyn Fn() -> bool,
) -> std::io::Result<Vec<u8>> {
    let mut file = fs::File::open(path)?;
    let mut remaining = allowance.saturating_add(1);
    let mut bytes = Vec::with_capacity(expected.min(remaining).min(8192) as usize);
    while remaining > 0 && active() {
        let prefix = bytes.is_empty();
        let chunk = remaining.min(if prefix { BINARY_SNIFF_BYTES as u64 } else { 256 * 1024 });
        let read = file.by_ref().take(chunk).read_to_end(&mut bytes)? as u64;
        if read < chunk || (prefix && bytes.contains(&0)) {
            break;
        }
        remaining -= read;
    }
    Ok(bytes)
}

fn push_error(report: &mut CandidateReport, detail: String) {
    if report.errors.len() < MAX_REPORTED_ERRORS {
        report.errors.push(detail);
    }
}

fn push_unscanned(report: &mut CandidateReport, path: &str, reason: &str, detail: String) {
    if report.unscanned.len() < MAX_REPORTED_ERRORS {
        report.unscanned.push(CandidateSkip {
            path: path.to_owned(),
            reason: reason.to_owned(),
            detail,
        });
    }
}

/// What one file's scan concluded, and whether it was allowed to finish.
#[derive(Debug, Clone, Copy)]
struct ScanOutcome {
    found: bool,
    complete: bool,
}

/// A compiled needle plus its path filters.
struct CandidateMatcher {
    needle: CompiledCandidateNeedle,
    include: Vec<codevalanche_text_core::search::Glob>,
    exclude: Vec<codevalanche_text_core::search::Glob>,
    whole_word: bool,
    limits: TextLimits,
}

enum CompiledCandidateNeedle {
    Literal { text: String, folded: bool },
    Regex(Box<codevalanche_text_core::search::Regex>),
}

impl CandidateMatcher {
    fn compile(
        needle: &GrepNeedle,
        include: &[String],
        exclude: &[String],
        whole_word: bool,
        limits: &IndexLimits,
    ) -> IndexResult<Self> {
        let text_limits = TextLimits {
            max_document_bytes: usize::try_from(limits.max_indexed_file_bytes).unwrap_or(usize::MAX),
            ..TextLimits::DEFAULT
        };
        let compiled = match needle {
            GrepNeedle::Literal { text, case_insensitive } => {
                if text.is_empty() {
                    return Err(IndexError::malformed_query(
                        "the needle is empty; an empty needle matches everywhere or nowhere, \
                         and neither is an answer a caller asked for",
                    ));
                }
                CompiledCandidateNeedle::Literal {
                    text: if *case_insensitive {
                        parity_fold_mapped(text).as_str().to_owned()
                    } else {
                        text.clone()
                    },
                    folded: *case_insensitive,
                }
            }
            GrepNeedle::Regex { pattern, case_insensitive, multi_line } => {
                if pattern.is_empty() {
                    return Err(IndexError::malformed_query("the pattern is empty"));
                }
                let options = codevalanche_text_core::search::RegexOptions {
                    case_insensitive: *case_insensitive,
                    multi_line: *multi_line,
                    dot_matches_newline: false,
                    anchored: false,
                };
                let regex = codevalanche_text_core::search::compile_regex(pattern, &options, &text_limits)
                    .map_err(|error| IndexError::from_text(&error, None))?;
                CompiledCandidateNeedle::Regex(Box::new(regex))
            }
        };
        Ok(Self {
            needle: compiled,
            include: compile_globs(include, &text_limits)?,
            exclude: compile_globs(exclude, &text_limits)?,
            whole_word,
            limits: text_limits,
        })
    }

    fn admits(&self, path: &str) -> bool {
        if self.exclude.iter().any(|glob| glob.is_match(path)) {
            return false;
        }
        self.include.is_empty() || self.include.iter().any(|glob| glob.is_match(path))
    }

    /// Does `text` contain the needle, and was the scan able to say for sure?
    ///
    /// The second half is not decoration. A step-bounded engine can stop before
    /// it has seen the whole document, and a bare `false` from a scan that ran
    /// out of steps is indistinguishable from a bare `false` from a scan that
    /// finished — one is a fact and the other is a guess. The caller needs to
    /// tell them apart, because acting on the guess removes a file from the
    /// candidate list and therefore removes real matches from the report.
    fn contains(&self, text: &str) -> IndexResult<ScanOutcome> {
        match &self.needle {
            CompiledCandidateNeedle::Literal { text: needle, folded } => {
                let haystack = folded.then(|| parity_fold_mapped(text));
                let subject = haystack.as_deref().unwrap_or(text);
                if !self.whole_word {
                    // A plain substring test has no budget and cannot be partial.
                    // It also asks nothing about WHERE the match is, so the
                    // fold's offset map is not consulted: this pass answers
                    // "yes" or "no" about a whole file and never hands an offset
                    // to anyone.
                    return Ok(ScanOutcome {
                        found: subject.contains(needle.as_str()),
                        complete: true,
                    });
                }
                // Whole-word cannot stop at the first raw match: that match may
                // sit inside a larger word. So the scan runs, and its
                // termination is carried out with the answer.
                let options =
                    SearchOptions { case: MatchCase::Sensitive, max_matches: 1, ..SearchOptions::default() };
                // Same reasoning as grep.rs: the cap describes the document the
                // caller gave us, and folding can make our copy of it longer.
                // Charging the caller for our own expansion would refuse the file,
                // and that refusal empties the whole candidate answer.
                let scan_limits = TextLimits {
                    max_document_bytes: if text.len() <= self.limits.max_document_bytes {
                        self.limits.max_document_bytes.max(subject.len())
                    } else {
                        self.limits.max_document_bytes
                    },
                    ..self.limits
                };
                // Only an accepted word consumes the one-hit budget. Test
                // neighbours in original coordinates when folding changed width.
                let scan = find_all_with_filter(subject, needle, &options, &scan_limits, |span| {
                    let original = haystack.as_ref().map_or(span, |f| f.original_byte_span(span));
                    is_whole_word(text, original.start, original.end)
                })
                .map_err(|error| IndexError::from_text(&error, None))?;
                let found = !scan.matches.is_empty();
                Ok(ScanOutcome { found, complete: found || scan.is_complete() })
            }
            CompiledCandidateNeedle::Regex(regex) => {
                let scan = regex
                    .find_all(text, &self.limits)
                    .map_err(|error| IndexError::from_text(&error, None))?;
                let found = if self.whole_word {
                    scan.matches
                        .iter()
                        .any(|hit| is_whole_word(text, hit.span.start, hit.span.end))
                } else {
                    !scan.matches.is_empty()
                };
                Ok(ScanOutcome { found, complete: scan.is_complete() })
            }
        }
    }
}

fn compile_globs(
    patterns: &[String],
    limits: &TextLimits,
) -> IndexResult<Vec<codevalanche_text_core::search::Glob>> {
    let options = codevalanche_text_core::search::GlobOptions {
        // Workspace path comparisons are case-insensitive in the incumbent,
        // matching the physical-target collision policy on Windows.
        case_insensitive: true,
        allow_leading_dot: true,
        separator: '/',
    };
    patterns
        .iter()
        .map(|pattern| {
            codevalanche_text_core::search::compile_glob(pattern, &options, limits)
                .map_err(|error| IndexError::from_text(&error, None))
        })
        .collect()
}

#[cfg(test)]
#[path = "candidates_tests.rs"]
mod tests;

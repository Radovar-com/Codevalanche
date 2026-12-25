//! Searching every file in the catalog for one needle.
//!
//! This replaces the incumbent TypeScript workspace search, and the half that
//! has to be replaced exactly is not the matching — it is the truncating. A
//! search over a workspace always has a cap, and a capped answer that looks
//! complete is worse than no answer: an agent that greps for a symbol, receives
//! 500 of the 900 call sites, and concludes it has seen them all will delete a
//! live one. So [`IndexLimits::max_search_matches`] and
//! [`IndexLimits::max_matches_per_file`] mirror the incumbent's caps
//! deliberately, and the two are reported on separate flags —
//! [`GrepFile::truncated`] for the per-file cap, [`GrepReport::truncated`] for
//! the global one — so a caller can always tell a complete answer from a capped
//! one. That distinction is the difference between a correct search tool and
//! one that quietly hides results.
//!
//! ## Coordinates
//!
//! `line` and `column` are 1-based and `column` counts Unicode scalar values,
//! not bytes, which is the text kernel's convention: a coordinate produced here
//! can be handed to an edit without translation. `start` and `end` are byte
//! offsets into the **decoded** document — BOM stripped, CRLF normalized to LF
//! — not into the bytes on disk. On a CRLF checkout the two differ by one byte
//! per preceding line, and the decoded form is the one every mutation in
//! Codevalanche addresses.
//!
//! ## Why the decode is strict
//!
//! The text kernel offers a lossy decode and names read-only consumers like
//! search as its audience. Search declines it anyway: a lossy decode
//! substitutes U+FFFD for bytes it could not interpret, which shifts every
//! offset after the substitution, and a caller that edits at a shifted offset
//! writes into the wrong place. A file that will not decode is skipped,
//! counted, and named in [`GrepReport::errors`]; it never aborts the pass,
//! because one odd file in a workspace must not cost the caller the other nine
//! thousand answers.
//!
//! ## Why the catalog's identity is not checked
//!
//! [`grep_catalog`] takes exactly one thing from the catalog: the list of
//! paths, in path order. Every file is read live, so a stale catalog cannot
//! produce a wrong line number — only a path that has since vanished, which
//! arrives as a read failure in `errors`, or a file created since the walk,
//! which is simply not searched. Refusing a stale catalog here would make
//! search the strictest consumer in the crate and buy no correctness.

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use codevalanche_text_core::encoding::{decode, looks_binary, DecodeOptions};
use codevalanche_text_core::lines::{split_lines, LineIndex};
use codevalanche_text_core::search::{
    compile_glob, compile_regex, find_all_with_filter, Glob, GlobOptions, Match, MatchCase,
    MatchTermination, Regex, RegexOptions, SearchOptions,
};
use codevalanche_text_core::TextLimits;

use crate::catalog::Catalog;
use crate::fold::{is_whole_word, parity_fold_mapped};
use crate::error::{IndexError, IndexErrorCode, IndexResult};
use crate::limits::IndexLimits;

/// Largest match text, and largest context line, carried in a report.
///
/// A regex as ordinary as `.*` turns a 2 MB minified line into a single 2 MB
/// match, and a report holding a few hundred of those is a response no caller
/// can render and no transport should carry. The cap is on the reported text
/// only: `end - start` always states the match's real length, so a caller can
/// see that what it holds is a prefix.
const MAX_MATCH_TEXT_BYTES: usize = 400;

/// How many leading bytes the binary sniff looks at.
///
/// The kernel's sniffer samples its own prefix, but slicing here as well keeps
/// a 4 MiB buffer from being handed to a function that will read 8 KiB of it.
const BINARY_SNIFF_BYTES: usize = 8 * 1024;

/// What to look for.
///
/// Two shapes, not one with an "isRegex" flag, because the two carry different
/// options: a literal has no notion of `multiLine`, and a request that could
/// set it on a literal would be a request whose meaning depends on a field the
/// caller was told to ignore.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GrepNeedle {
    /// An exact byte sequence. `case_insensitive` uses the product's fold —
    /// every BMP code point whose lowercase is a single BMP character, which is
    /// the rule the incumbent TypeScript search applies — and not the text
    /// kernel's ASCII-only mode, because half a fold answers a different
    /// question than the caller asked and never says so.
    #[serde(rename_all = "camelCase")]
    Literal {
        text: String,
        #[serde(default)]
        case_insensitive: bool,
    },
    /// A pattern for the kernel's step-bounded NFA. No backtracking, no
    /// lookaround: a workspace agent can be induced to search for an
    /// adversarial pattern, and the engine that cannot be made to run for an
    /// hour is the only one safe to expose.
    #[serde(rename_all = "camelCase")]
    Regex {
        pattern: String,
        #[serde(default)]
        case_insensitive: bool,
        /// Make `^` and `$` match at line boundaries rather than at the ends of
        /// the file.
        #[serde(default)]
        multi_line: bool,
    },
}

/// One search over one set of files.
///
/// `max_matches` and `max_matches_per_file` **refine** the envelope, they never
/// raise it: the smaller of the request and [`IndexLimits`] wins. A request
/// that could raise a limit would make the limit advisory, and an advisory
/// bound on a user-supplied workspace is not a bound.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GrepRequest {
    /// What to look for. Deserializing a request without one yields the empty
    /// literal, which every entry point refuses as a malformed query — a loud
    /// failure rather than a search for "" that matches everywhere.
    pub needle: GrepNeedle,
    /// Globs a path must match to be searched. Empty means every path.
    pub include: Vec<String>,
    /// Globs that remove a path from the search. An exclude beats an include:
    /// a rule that another rule can override is not an exclusion.
    pub exclude: Vec<String>,
    /// Cap on matches across all files. `None` takes
    /// [`IndexLimits::max_search_matches`].
    pub max_matches: Option<usize>,
    /// Cap on matches from a single file, so one generated file cannot spend
    /// the whole global budget. `None` takes
    /// [`IndexLimits::max_matches_per_file`].
    pub max_matches_per_file: Option<usize>,
    /// Lines of context to carry on each side of a match.
    pub context_lines: usize,
    /// Skip files that sniff as binary instead of searching them.
    pub skip_binary: bool,
    /// Keep only matches that stand alone as a word.
    ///
    /// Present because the incumbent search has it and a replacement that
    /// silently ignores the option would return MORE results than the search it
    /// replaces — the direction that gets a rename applied to a substring of an
    /// unrelated identifier.
    pub whole_word: bool,
}

impl Default for GrepRequest {
    /// Skips binaries and carries no context: the shape a workspace search
    /// wants before anyone tunes it. The needle is deliberately the empty
    /// literal — there is no sensible default for "what to look for", so the
    /// default is the one value that is refused rather than one that silently
    /// searches for something.
    fn default() -> Self {
        Self {
            needle: GrepNeedle::Literal { text: String::new(), case_insensitive: false },
            include: Vec::new(),
            exclude: Vec::new(),
            max_matches: None,
            max_matches_per_file: None,
            context_lines: 0,
            skip_binary: true,
            whole_word: false,
        }
    }
}

/// One occurrence, located three ways because three callers need three things:
/// a human reads `line`/`column`, an editor splices at `start`/`end`, and a
/// renderer shows `text` with its context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepMatch {
    /// 1-based line of the match's first byte.
    pub line: usize,
    /// 1-based column in Unicode scalar values. Counting bytes here would
    /// report column 8 for a match that a human and an editor both see at
    /// column 5.
    pub column: usize,
    /// Byte offset of the match in the decoded document.
    pub start: usize,
    /// Byte offset one past the match in the decoded document.
    pub end: usize,
    /// `start` expressed in UTF-16 code units.
    ///
    /// # Why a second set of coordinates exists
    ///
    /// The consumer of this kernel is JavaScript, where a string index IS a
    /// UTF-16 code-unit offset, and the product's search-replace splices edits
    /// with exactly those indices. Handing it a byte offset in a field it will
    /// use as a string index is not a rounding error: on any line containing a
    /// non-ASCII character the splice lands in the wrong place, and the result
    /// is a corrupted file rather than a wrong search result.
    ///
    /// Both sets are published rather than one converted, because both are
    /// genuinely needed — the text kernel splices at bytes, the renderer counts
    /// scalars, and JavaScript counts UTF-16 units. Converting at the boundary
    /// would mean the caller doing the conversion is the caller least able to,
    /// having never seen the document.
    pub utf16_start: usize,
    /// `end` expressed in UTF-16 code units.
    pub utf16_end: usize,
    /// `column` expressed in UTF-16 code units, 1-based.
    ///
    /// Differs from [`Self::column`] only for astral characters, which occupy
    /// one scalar value and TWO UTF-16 units: an emoji before the match shifts
    /// this by one relative to `column`, and that single character is the
    /// difference between an edit that lands and an edit that does not.
    pub utf16_column: usize,
    /// The matched text, clipped to 400 bytes on a character boundary.
    ///
    /// The match, not the line it sits on. Clipping a line would cut away a
    /// match that begins at column 4000 of a minified bundle and leave a report
    /// whose `column` points past the end of its own `text`; clipping the match
    /// cannot. The surrounding lines arrive in `before` and `after`.
    pub text: String,
    /// Context lines above the match, nearest last, clipped like `text`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub before: Vec<String>,
    /// Context lines below the match, nearest first, clipped like `text`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub after: Vec<String>,
}

/// Every match found in one file.
///
/// A file with no matches is not reported at all — [`GrepReport::files_searched`]
/// carries the count, and a list padded with empty entries is a list nobody
/// scrolls to the end of.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepFile {
    /// Workspace-relative, forward-slash separated, exactly as the catalog
    /// spells it.
    pub path: String,
    pub matches: Vec<GrepMatch>,
    /// This file holds more matches than are listed: its own cap was reached,
    /// the global budget ran out inside it, or the regex step budget was spent
    /// before the file was exhausted.
    pub truncated: bool,
}

/// The whole answer, including what it could not answer.
///
/// `files_searched`, `files_skipped`, and `errors` are not diagnostics; they
/// are part of the result. "No matches in 4000 files" and "no matches in 40
/// files because 3960 would not decode" are different answers to the same
/// question, and only one of them means the workspace is clean.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepReport {
    /// Files with at least one match, in catalog order, which is path order.
    pub files: Vec<GrepFile>,
    pub total_matches: usize,
    /// The search stopped early on the global cap or the pass byte budget.
    ///
    /// It says the answer is a prefix, not that more matches certainly exist:
    /// the files it never opened may have held none. What it never does is let
    /// a capped answer pass for a complete one.
    pub truncated: bool,
    /// Files whose content was read and matched against.
    pub files_searched: usize,
    /// Candidate files declined without searching: binary, unreadable,
    /// undecodable, over the content-index size bound, or an unfollowed link.
    /// A path removed by `include`/`exclude` is not counted here — it was never
    /// a candidate.
    pub files_skipped: usize,
    /// One rendered [`IndexError`] per file that failed, in encounter order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
}

/// Searches every file in `catalog`, in path order, under `root`.
///
/// Path order comes free from the catalog's `BTreeMap`, and it is what makes
/// two runs over an unchanged tree return byte-identical reports — a report
/// that reordered itself between runs could not be cached, diffed, or golden-
/// tested.
///
/// The globs are compiled once, before the loop. Compiling them per file would
/// turn a linear search into a quadratic one on the number of patterns, and the
/// per-file cost of a search is already the thing this crate exists to keep
/// small.
///
/// # Errors
///
/// * `RootMissing` when `root` is not an existing directory. Checked once, up
///   front, because the alternative is one read failure per catalog entry
///   describing the same single fact.
/// * `PathInvalid` when a catalog entry is not a workspace-relative path —
///   absolute, rooted, or carrying a `..`. That entry did not come from this
///   crate's walker, and skipping it quietly would hide a tampered catalog
///   pointing the search outside the workspace.
/// * `MalformedQuery` for a needle or glob the text kernel refuses, and
///   `LimitExceeded` for more filter globs than the envelope allows.
///
/// Everything else that goes wrong with a single file — it vanished, it will
/// not decode, it is too large — is recorded and the pass continues.
pub fn grep_catalog(
    root: &Path,
    catalog: &Catalog,
    request: &GrepRequest,
    limits: &IndexLimits,
) -> IndexResult<GrepReport> {
    let query = CompiledQuery::compile(request, limits)?;
    if !root.is_dir() {
        return Err(IndexError::new(
            IndexErrorCode::RootMissing,
            "search root does not exist or is not a directory",
        )
        .with_path(root.display().to_string()));
    }

    let mut report = GrepReport::default();
    let mut pass_bytes: u64 = 0;

    for entry in catalog.files() {
        if !query.admits(&entry.path) {
            continue;
        }
        if report.total_matches >= query.global_cap {
            // A candidate remains and there is no budget left to search it, so
            // the answer is a prefix and says so.
            report.truncated = true;
            break;
        }
        // An unfollowed link is skipped for the same reason the walk did not
        // follow it: reading through it searches content that is not in this
        // workspace. An entry the walk already declined to read on size is not
        // re-litigated here.
        if entry.is_link || entry.content_skipped || !limits.indexes_content(entry.identity.size) {
            report.files_skipped += 1;
            continue;
        }

        let target = workspace_path(root, &entry.path)?;
        let bytes = match fs::read(&target) {
            Ok(bytes) => bytes,
            Err(error) => {
                report.files_skipped += 1;
                let failure = IndexError::read_failed(&entry.path, error.to_string());
                report.errors.push(failure.to_string());
                continue;
            }
        };

        pass_bytes = pass_bytes.saturating_add(bytes.len() as u64);
        if let Err(error) = limits.check_pass_bytes(pass_bytes) {
            // Reading four gigabytes and then discarding the matches would be
            // strictly worse than stopping and saying where the answer ends.
            report.truncated = true;
            report.errors.push(error.to_string());
            break;
        }

        if query.skip_binary && looks_binary(&bytes[..bytes.len().min(BINARY_SNIFF_BYTES)]) {
            report.files_skipped += 1;
            continue;
        }

        let decoded = match decode(&bytes, &DecodeOptions::STRICT, &query.base_limits) {
            Ok(decoded) => decoded,
            Err(error) => {
                report.files_skipped += 1;
                report.errors.push(IndexError::from_text(&error, Some(&entry.path)).to_string());
                continue;
            }
        };

        let budget = query.global_cap - report.total_matches;
        let outcome = query.search(&entry.path, &decoded.text, budget)?;
        report.files_searched += 1;
        if let Some(note) = outcome.note {
            report.errors.push(note);
        }
        if outcome.stopped_globally {
            report.truncated = true;
        }
        if !outcome.matches.is_empty() || outcome.truncated {
            report.total_matches += outcome.matches.len();
            report.files.push(GrepFile {
                path: entry.path.clone(),
                matches: outcome.matches,
                truncated: outcome.truncated,
            });
        }
    }

    Ok(report)
}

/// Searches one document the caller already holds.
///
/// This is the same matcher [`grep_catalog`] runs, exposed for text that never
/// touched the filesystem — an unsaved buffer, a generated file, a fixture.
/// `path` is used for the report and for the request's `include`/`exclude`
/// filters, which are applied here too: a path the filters remove yields an
/// empty [`GrepFile`] rather than an error, so a caller can pass one request
/// through both entry points unchanged.
///
/// Both caps apply. A single-file search cannot exceed the global cap either,
/// so the effective ceiling is the smaller of the two.
///
/// # Errors
///
/// `MalformedQuery` for a bad needle or glob, and `LimitExceeded` when `text`
/// is larger than [`IndexLimits::max_indexed_file_bytes`]. The size refusal is
/// an error here rather than a skip because there is no report to record a skip
/// in — the caller handed this document over on purpose.
///
/// A regex step budget spent before the document is exhausted sets `truncated`
/// on the result. The explanatory note that [`grep_catalog`] would put in
/// `errors` has nowhere to go in a single [`GrepFile`], so the flag carries the
/// whole message: the list is incomplete.
pub fn grep_text(
    path: &str,
    text: &str,
    request: &GrepRequest,
    limits: &IndexLimits,
) -> IndexResult<GrepFile> {
    let query = CompiledQuery::compile(request, limits)?;
    if text.len() as u64 > limits.max_indexed_file_bytes {
        return Err(IndexError::limit_exceeded(format!(
            "grep was handed {} bytes, limit is {}",
            text.len(),
            limits.max_indexed_file_bytes
        ))
        .with_path(path));
    }
    if !query.admits(path) {
        return Ok(GrepFile { path: path.to_owned(), matches: Vec::new(), truncated: false });
    }
    let outcome = query.search(path, text, query.global_cap)?;
    Ok(GrepFile { path: path.to_owned(), matches: outcome.matches, truncated: outcome.truncated })
}

// ------------------------------------------------------------------ internals

/// The needle after compilation, so the pattern is parsed once per search
/// rather than once per file.
#[derive(Debug)]
enum CompiledNeedle {
    /// A literal, already folded when the search is case-insensitive.
    ///
    /// The fold happens at compile time for the needle and per file for the
    /// haystack, rather than being delegated to [`MatchCase`], because the
    /// kernel's insensitive mode folds ASCII only while the product's search
    /// folds every BMP character whose lowercase is a single BMP character.
    /// Matching the product is the requirement; the kernel's mode is the weaker
    /// one.
    Literal { text: String, folded: bool },
    Regex(Box<Regex>),
}

/// A request with every pattern compiled and every cap resolved.
///
/// Resolving the caps here, once, is what keeps the two `min` operations from
/// being repeated — and eventually forgotten — at each place that enforces one.
#[derive(Debug)]
struct CompiledQuery {
    needle: CompiledNeedle,
    include: Vec<Glob>,
    exclude: Vec<Glob>,
    whole_word: bool,
    per_file_cap: usize,
    global_cap: usize,
    context_lines: usize,
    skip_binary: bool,
    base_limits: TextLimits,
}

/// What one file's search produced, before it is folded into the report.
struct FileOutcome {
    matches: Vec<GrepMatch>,
    /// This file has more matches than `matches` lists.
    truncated: bool,
    /// The global budget, not this file's own cap, is what cut it short.
    stopped_globally: bool,
    /// A rendered error for a file whose scan ran out of step budget.
    note: Option<String>,
}

impl CompiledQuery {
    /// Parses everything the caller supplied, once, before a single file is
    /// opened.
    ///
    /// Every refusal a search can produce for a bad request happens here, so a
    /// query that survives compilation cannot fail halfway through a tree and
    /// leave the caller holding a partial report plus an error about a typo in
    /// its own pattern.
    fn compile(request: &GrepRequest, limits: &IndexLimits) -> IndexResult<Self> {
        let filters = request.include.len() + request.exclude.len();
        if filters > limits.max_ignore_rules {
            return Err(IndexError::limit_exceeded(format!(
                "{filters} search filters, limit is {}",
                limits.max_ignore_rules
            )));
        }

        let base_limits = TextLimits {
            max_document_bytes: usize::try_from(limits.max_indexed_file_bytes)
                .unwrap_or(usize::MAX),
            ..TextLimits::DEFAULT
        };

        let needle = match &request.needle {
            GrepNeedle::Literal { text, case_insensitive } => {
                if text.is_empty() {
                    return Err(IndexError::malformed_query(
                        "the needle is empty; an empty needle matches at every offset or at none, \
                         and neither is an answer a caller asked for",
                    ));
                }
                CompiledNeedle::Literal {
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
                    return Err(IndexError::malformed_query(
                        "the pattern is empty; it would report a zero-width match at every \
                         position in every file",
                    ));
                }
                let options = RegexOptions {
                    case_insensitive: *case_insensitive,
                    multi_line: *multi_line,
                    dot_matches_newline: false,
                    anchored: false,
                };
                let regex = compile_regex(pattern, &options, &base_limits)
                    .map_err(|error| query_error(&format!("pattern `{pattern}`"), &error))?;
                CompiledNeedle::Regex(Box::new(regex))
            }
        };

        Ok(Self {
            needle,
            include: compile_filters(&request.include, &base_limits)?,
            exclude: compile_filters(&request.exclude, &base_limits)?,
            whole_word: request.whole_word,
            per_file_cap: cap(request.max_matches_per_file, limits.max_matches_per_file),
            global_cap: cap(request.max_matches, limits.max_search_matches),
            context_lines: request.context_lines,
            skip_binary: request.skip_binary,
            base_limits,
        })
    }

    /// Whether this path is searched at all.
    ///
    /// No include means every path; any exclude removes the path whatever the
    /// includes say.
    fn admits(&self, path: &str) -> bool {
        if !self.include.is_empty() && !self.include.iter().any(|glob| glob.is_match(path)) {
            return false;
        }
        !self.exclude.iter().any(|glob| glob.is_match(path))
    }

    /// Runs the needle over one document under a remaining global `budget`.
    ///
    /// The scan is asked for one match more than it may keep. That extra match
    /// is the whole mechanism behind an honest `truncated`: without it, a file
    /// holding exactly the cap and a file holding a thousand look identical.
    fn search(&self, path: &str, text: &str, budget: usize) -> IndexResult<FileOutcome> {
        let capacity = self.per_file_cap.min(budget);
        let limits = TextLimits { max_matches: capacity.saturating_add(1), ..self.base_limits };

        let scan = match &self.needle {
            CompiledNeedle::Literal { text: needle, folded } => {
                // Twenty-six BMP capitals change UTF-8 length when they fold, so
                // an offset found in the folded haystack does NOT address the
                // same byte in the original. Everything below this point —
                // whole-word tests, line lookup, preview slicing, the UTF-16
                // translation — reads the ORIGINAL `text`, so the spans are put
                // back into its coordinates here, before anything can use them.
                // Doing it later, or in only some of those places, is how a
                // search stops missing a match and starts editing the wrong
                // bytes instead.
                let haystack = folded.then(|| parity_fold_mapped(text));
                let subject = haystack.as_deref().unwrap_or(text);
                // The cap describes the document the CALLER handed us, not our internal
                // folded copy of it. Two of the twenty-six width-changing capitals GROW
                // when they fold - U+023A and U+023E go from two bytes to three - so a
                // file that clears max_indexed_file_bytes can exceed it after folding.
                // That error propagates out and empties the whole answer for the
                // workspace: the same shape of defect the decode path carried until one
                // commit ago. Judge the original, then let the folded copy be whatever
                // length folding produced.
                let scan_limits = TextLimits {
                    max_document_bytes: if text.len() <= limits.max_document_bytes {
                        limits.max_document_bytes.max(subject.len())
                    } else {
                        limits.max_document_bytes
                    },
                    ..limits
                };
                let options =
                    SearchOptions { case: MatchCase::Sensitive, ..SearchOptions::default() };
                let mut scan = find_all_with_filter(subject, needle, &options, &scan_limits, |found| {
                    if !self.whole_word {
                        return true;
                    }
                    let span = haystack.as_ref().map_or(found.start..found.end, |folded| {
                        folded.original_span(found.start..found.end)
                    });
                    is_whole_word(text, span.start, span.end)
                })
                    .map_err(|error| IndexError::from_text(&error, Some(path)))?;
                if let Some(folded) = haystack.as_ref() {
                    folded.restore_original_spans(&mut scan.matches);
                }
                scan
            }
            CompiledNeedle::Regex(regex) => regex
                .find_all_filtered(text, &limits, |found| {
                    !self.whole_word || is_whole_word(text, found.start, found.end)
                })
                .map_err(|error| IndexError::from_text(&error, Some(path)))?,
        };

        // Both matchers count only accepted original-coordinate spans toward the cap.
        let kept = &scan.matches;

        let overflow = kept.len() > capacity;
        let starved = matches!(scan.termination, MatchTermination::StepBudgetReached);
        let note = starved.then(|| {
            IndexError::limit_exceeded(
                "the match step budget was spent before the file was exhausted; its match list is \
                 incomplete",
            )
            .with_path(path)
            .to_string()
        });

        let index = LineIndex::build_unchecked(text);
        let lines = if self.context_lines > 0 { split_lines(text) } else { Vec::new() };
        let mut matches = Vec::with_capacity(kept.len().min(capacity));
        // One cursor for the whole file: matches arrive in increasing byte order,
        // so the UTF-16 translation costs a single forward pass rather than one
        // partial rescan per match.
        let mut cursor = Utf16Cursor::new();
        for found in kept.iter().take(capacity) {
            matches.push(self.render(text, &index, &lines, found, &mut cursor)?);
        }

        Ok(FileOutcome {
            matches,
            truncated: overflow || starved,
            // When the two caps are equal the global one is the one that binds:
            // it is the budget the next file would have inherited.
            stopped_globally: overflow && budget <= self.per_file_cap,
            note,
        })
    }

    /// Turns a kernel match into a reportable one: human coordinate, clipped
    /// text, context lines.
    ///
    /// `cursor` is threaded through rather than recreated because matches
    /// arrive in increasing byte order: converting each offset from the start of
    /// the document independently would be quadratic on a file with many hits,
    /// which is exactly the file where the search is worth doing at all.
    fn render(
        &self,
        text: &str,
        index: &LineIndex,
        lines: &[&str],
        found: &Match,
        cursor: &mut Utf16Cursor,
    ) -> IndexResult<GrepMatch> {
        let span = found.span;
        let position = index.position_at(text, span.start)?;
        let (before, after) = self.context(lines, position.line);
        // `position.line` is 1-based; `line_start` indexes from 0. Getting this
        // wrong asked for a line one past the end of every single-line document.
        let line_start = index.line_start(position.line.saturating_sub(1))?;
        let utf16_line_start = cursor.at(text, line_start);
        let utf16_start = cursor.at(text, span.start);
        let utf16_end = cursor.at(text, span.end);
        debug_assert!(
            utf16_line_start <= utf16_start,
            "line start {utf16_line_start} is past the match at {utf16_start}",
        );
        Ok(GrepMatch {
            line: position.line,
            column: position.column,
            start: span.start,
            end: span.end,
            utf16_start,
            utf16_end,
            utf16_column: utf16_start.saturating_sub(utf16_line_start) + 1,
            text: clip(span.slice(text).unwrap_or_default()),
            before,
            after,
        })
    }

    /// The lines around a 1-based `line`, clamped at both ends of the document.
    fn context(&self, lines: &[&str], line: usize) -> (Vec<String>, Vec<String>) {
        if self.context_lines == 0 || lines.is_empty() {
            return (Vec::new(), Vec::new());
        }
        let here = line.saturating_sub(1).min(lines.len() - 1);
        let first = here.saturating_sub(self.context_lines);
        let last = here.saturating_add(self.context_lines).saturating_add(1).min(lines.len());
        let before = lines[first..here].iter().map(|text| clip(text)).collect();
        let after = lines[here + 1..last].iter().map(|text| clip(text)).collect();
        (before, after)
    }
}

/// Compiles one side of the path filter.
///
/// Wildcards are allowed to reach into dotfiles here, which is the opposite of
/// the kernel's default. That default protects delete and ignore rules, where a
/// `*` that swallows `.git` is a disaster. A search filter is read-only, and a
/// `**/*.yml` that silently refuses to look inside `.github` is a search that
/// lies about what the workspace contains. Case stays sensitive so the same
/// workspace does not answer differently on Windows and Linux.
fn compile_filters(patterns: &[String], limits: &TextLimits) -> IndexResult<Vec<Glob>> {
    let options = GlobOptions { case_insensitive: false, allow_leading_dot: true, separator: '/' };
    patterns
        .iter()
        .map(|pattern| {
            compile_glob(pattern, &options, limits)
                .map_err(|error| query_error(&format!("filter `{pattern}`"), &error))
        })
        .collect()
}

/// A caller-supplied pattern the text kernel refused.
///
/// Reported as `MalformedQuery` rather than as a wrapped kernel code because
/// `IndexErrorCode::is_caller_fixable` is what a caller branches on, and the
/// fix really is "send a different query". The kernel's own detail is kept, so
/// the offset it points at survives.
fn query_error(subject: &str, error: &codevalanche_text_core::TextError) -> IndexError {
    IndexError::malformed_query(format!("{subject} was refused: {}", error.detail))
}

/// The effective cap: a request may lower the envelope's bound, never raise it.
fn cap(requested: Option<usize>, ceiling: usize) -> usize {
    requested.map_or(ceiling, |value| value.min(ceiling))
}

/// Clips reported text to [`MAX_MATCH_TEXT_BYTES`] on a character boundary.
///
/// A prefix, with nothing appended. An ellipsis would make the field stop being
/// a substring of the document, and a caller that highlighted it against the
/// original would highlight the wrong bytes.
fn clip(text: &str) -> String {
    if text.len() <= MAX_MATCH_TEXT_BYTES {
        return text.to_owned();
    }
    let mut end = MAX_MATCH_TEXT_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

/// Joins a catalog path onto the root, refusing anything that is not a
/// workspace-relative path.
///
/// Each segment must be a single ordinary component. That rejects `..`, a
/// leading separator, and — the reason this is written by component rather than
/// by string — a Windows drive prefix: `PathBuf::push("C:")` discards the root
/// it was pushed onto, so a catalog entry spelled `C:/Windows/win.ini` would
/// otherwise point the search at a file the workspace has never seen.
/// Resolve a catalog path under `root`, refusing anything that could leave it.
///
/// `pub(crate)` so [`crate::candidates`] uses the same resolver rather than a
/// second one: a pre-pass that resolved paths differently from the report it
/// feeds would be a containment boundary with two definitions.
pub(crate) fn workspace_path(root: &Path, relative: &str) -> IndexResult<PathBuf> {
    if relative.is_empty() {
        return Err(IndexError::new(
            IndexErrorCode::PathInvalid,
            "catalog entry has an empty path",
        ));
    }
    let mut target = root.to_path_buf();
    for segment in relative.split(['/', '\\']) {
        let mut parts = Path::new(segment).components();
        match (parts.next(), parts.next()) {
            (Some(Component::Normal(part)), None) => target.push(part),
            _ => {
                return Err(IndexError::new(
                    IndexErrorCode::PathInvalid,
                    format!("catalog entry is not a workspace-relative path: segment `{segment}`"),
                )
                .with_path(relative))
            }
        }
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use crate::catalog::{FileEntry, FileIdentity};

    /// A temp directory that cleans up after itself. Every test writes only
    /// inside the directory it creates and never walks outside it.
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            static SEQUENCE: AtomicU64 = AtomicU64::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|since| since.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "codevalanche-index-grep-{tag}-{}-{}-{nanos:x}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    /// A workspace of written files plus the catalog that names them.
    struct Fixture {
        dir: TempDir,
        catalog: Catalog,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            let dir = TempDir::new(tag);
            let catalog = Catalog::new(dir.path().display().to_string());
            Self { dir, catalog }
        }

        fn root(&self) -> &Path {
            self.dir.path()
        }

        fn write(&mut self, relative: &str, bytes: &[u8]) -> &mut Self {
            let target = self.root().join(relative);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(&target, bytes).expect("write fixture file");
            self.catalog.insert(FileEntry {
                path: relative.to_owned(),
                identity: FileIdentity {
                    size: bytes.len() as u64,
                    modified_ms: None,
                    sha256: None,
                },
                is_dir: false,
                is_link: false,
                content_skipped: false,
            });
            self
        }

        /// Records an entry the filesystem does not back, for the paths that
        /// must be refused or reported rather than read.
        fn claim(&mut self, relative: &str, mutate: impl FnOnce(&mut FileEntry)) -> &mut Self {
            let mut entry = FileEntry {
                path: relative.to_owned(),
                identity: FileIdentity { size: 1, modified_ms: None, sha256: None },
                is_dir: false,
                is_link: false,
                content_skipped: false,
            };
            mutate(&mut entry);
            self.catalog.insert(entry);
            self
        }

        fn grep(&self, request: &GrepRequest, limits: &IndexLimits) -> GrepReport {
            grep_catalog(self.root(), &self.catalog, request, limits).expect("search should run")
        }
    }

    fn literal(text: &str) -> GrepRequest {
        GrepRequest {
            needle: GrepNeedle::Literal { text: text.to_owned(), case_insensitive: false },
            ..GrepRequest::default()
        }
    }

    fn regex(pattern: &str) -> GrepRequest {
        GrepRequest {
            needle: GrepNeedle::Regex {
                pattern: pattern.to_owned(),
                case_insensitive: false,
                multi_line: false,
            },
            ..GrepRequest::default()
        }
    }

    fn only(report: &GrepReport) -> &GrepFile {
        assert_eq!(report.files.len(), 1, "expected exactly one file: {report:?}");
        &report.files[0]
    }

    #[test]
    fn a_literal_match_reports_its_span_and_a_one_based_coordinate() {
        let mut fixture = Fixture::new("literal");
        fixture.write("src/a.rs", b"let x = 1;\nlet needle = 2;\n");

        let report = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(report.total_matches, 1);
        assert_eq!(report.files_searched, 1);
        assert_eq!(report.files_skipped, 0);
        assert!(!report.truncated);
        assert!(report.errors.is_empty());

        let file = only(&report);
        assert_eq!(file.path, "src/a.rs");
        assert!(!file.truncated);
        let found = &file.matches[0];
        assert_eq!((found.line, found.column), (2, 5));
        assert_eq!((found.start, found.end), (15, 21));
        assert_eq!(found.text, "needle");
        assert!(found.before.is_empty() && found.after.is_empty());
    }

    #[test]
    fn a_regex_match_reports_the_span_the_pattern_actually_covered() {
        let mut fixture = Fixture::new("regex");
        fixture.write("a.txt", b"id=41 id=42\n");

        let report = fixture.grep(&regex("id=4[0-9]"), &IndexLimits::DEFAULT);
        let file = only(&report);
        assert_eq!(file.matches.len(), 2);
        assert_eq!((file.matches[0].start, file.matches[0].end), (0, 5));
        assert_eq!((file.matches[0].line, file.matches[0].column), (1, 1));
        assert_eq!(file.matches[1].text, "id=42");
        assert_eq!((file.matches[1].start, file.matches[1].end), (6, 11));
        assert_eq!((file.matches[1].line, file.matches[1].column), (1, 7));
    }

    #[test]
    fn multi_line_anchors_a_caret_to_each_line_instead_of_the_file() {
        let mut fixture = Fixture::new("multiline");
        fixture.write("a.txt", b"fn one\nfn two\n");

        let anchored = GrepRequest {
            needle: GrepNeedle::Regex {
                pattern: "^fn .*".to_owned(),
                case_insensitive: false,
                multi_line: true,
            },
            ..GrepRequest::default()
        };
        let report = fixture.grep(&anchored, &IndexLimits::DEFAULT);
        assert_eq!(report.total_matches, 2, "both lines start with the pattern");

        let file_anchored = GrepRequest {
            needle: GrepNeedle::Regex {
                pattern: "^fn .*".to_owned(),
                case_insensitive: false,
                multi_line: false,
            },
            ..GrepRequest::default()
        };
        let report = fixture.grep(&file_anchored, &IndexLimits::DEFAULT);
        assert_eq!(report.total_matches, 1, "only the file's first line is anchored");
    }

    #[test]
    fn case_insensitivity_is_a_property_of_the_needle_for_both_kinds() {
        let mut fixture = Fixture::new("case");
        fixture.write("a.txt", b"Needle NEEDLE needle\n");

        let sensitive = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(sensitive.total_matches, 1);

        let folded = GrepRequest {
            needle: GrepNeedle::Literal { text: "needle".to_owned(), case_insensitive: true },
            ..GrepRequest::default()
        };
        assert_eq!(fixture.grep(&folded, &IndexLimits::DEFAULT).total_matches, 3);

        let folded_regex = GrepRequest {
            needle: GrepNeedle::Regex {
                pattern: "n[e]+dle".to_owned(),
                case_insensitive: true,
                multi_line: false,
            },
            ..GrepRequest::default()
        };
        assert_eq!(fixture.grep(&folded_regex, &IndexLimits::DEFAULT).total_matches, 3);
    }

    fn folded_literal(text: &str) -> GrepRequest {
        GrepRequest {
            needle: GrepNeedle::Literal { text: text.to_owned(), case_insensitive: true },
            ..GrepRequest::default()
        }
    }

    #[test]
    fn a_capital_that_shrinks_when_folded_is_found_and_still_spans_the_original() {
        // I5. `\u{212A}` KELVIN SIGN lowercases to a plain `k`, so the incumbent
        // finds this and the Rust engine used to walk straight past it — no
        // error, no warning, one answer short. The control on the next line is
        // the point: a fix that finds everything is not a fix.
        let doc = "100 \u{212A} of ice and a NEEDLE\n";
        let file = grep_text("kelvin.ts", doc, &folded_literal("100 k of"), &IndexLimits::DEFAULT)
            .expect("search should run");
        assert_eq!(file.matches.len(), 1, "the KELVIN SIGN was missed again");
        let found = &file.matches[0];
        // Three bytes in the original, one in the folded text — so a span that
        // was never translated would be two bytes short and slice `100 \u{212A} o`.
        assert_eq!((found.start, found.end), (0, 10));
        assert_eq!(&doc[found.start..found.end], "100 \u{212A} of");
        assert_eq!(found.text, "100 \u{212A} of");

        // And a match that sits AFTER the shrinking capital, which is where an
        // untranslated offset stops being short and starts being wrong.
        let file = grep_text("kelvin.ts", doc, &folded_literal("needle"), &IndexLimits::DEFAULT)
            .expect("search should run");
        let found = &file.matches[0];
        assert_eq!((found.start, found.end), (21, 27));
        assert_eq!(&doc[found.start..found.end], "NEEDLE");
        assert_eq!(found.text, "NEEDLE");
        // The translation is load-bearing, not decorative: the offset the
        // matcher actually produced was 19, and 19 in this document is the `a `
        // two bytes earlier. A fix that folded without translating would report
        // that, and an edit spliced there would eat the wrong bytes.
        let untranslated = 19;
        assert_ne!(untranslated, found.start);
        assert_eq!(&doc[untranslated..untranslated + "NEEDLE".len()], "a NEED");
        // UTF-16 is undisturbed by the fold, so the column is counted from the
        // original and not from a text two bytes shorter.
        assert_eq!(found.utf16_start, doc[..found.start].encode_utf16().count());
        assert_eq!(found.utf16_end, doc[..found.end].encode_utf16().count());
        // `column` counts characters and `utf16_column` counts code units; the
        // KELVIN SIGN is one of each, so both land on 20 while the byte offset
        // is 21. All three have to come from the ORIGINAL to agree.
        assert_eq!((found.line, found.column), (1, 20));
        assert_eq!(found.utf16_column, 20);

        let plain = "100 k of ice and a NEEDLE\n";
        let control = grep_text("plain.ts", plain, &folded_literal("100 k of"), &IndexLimits::DEFAULT)
            .expect("search should run");
        assert_eq!(control.matches.len(), 1, "the plain control stopped matching");
        assert_eq!(control.matches[0].text, "100 k of");
    }

    #[test]
    fn a_capital_that_grows_when_folded_moves_offsets_the_other_way() {
        // U+023A is one of the two that get LONGER when lowered, so an
        // untranslated offset overshoots instead of undershooting, and an
        // off-by-one that cancels in the shrinking direction shows up here.
        let doc = "\u{023A}RCTIC and the NEEDLE\n";
        let file = grep_text("arctic.ts", doc, &folded_literal("needle"), &IndexLimits::DEFAULT)
            .expect("search should run");
        let found = &file.matches[0];
        assert_eq!(&doc[found.start..found.end], "NEEDLE");
        assert_eq!(found.text, "NEEDLE");

        // The capital itself, matched through its lowercase, must span all of
        // the two bytes it occupies in the original and not the three its
        // lowercase occupies in the folded copy.
        let file = grep_text("arctic.ts", doc, &folded_literal("\u{2C65}"), &IndexLimits::DEFAULT)
            .expect("search should run");
        assert_eq!(file.matches[0].start, 0);
        assert_eq!(file.matches[0].end, "\u{023A}".len());
        assert_eq!(file.matches[0].text, "\u{023A}");
    }

    #[test]
    fn a_match_straddling_a_folded_capital_slices_the_original() {
        // The arrangement where only ONE end of the span goes through the map,
        // which is the one an off-by-one survives.
        let doc = "PRE\u{212A}POST\n";
        let file = grep_text("straddle.ts", doc, &folded_literal("ekpo"), &IndexLimits::DEFAULT)
            .expect("search should run");
        let found = &file.matches[0];
        assert_eq!(&doc[found.start..found.end], "E\u{212A}PO");
        assert_eq!(found.text, "E\u{212A}PO");
    }

    #[test]
    fn whole_word_judges_the_neighbours_of_the_original_not_the_folded_copy() {
        // `is_whole_word` reads the bytes on either side of the span out of the
        // ORIGINAL document. Feed it a folded offset and it inspects some other
        // position entirely — here, two bytes to the left, which is inside the
        // KELVIN SIGN and therefore not a word byte, so the glued match would
        // be wrongly reported as standing alone.
        let doc = "\u{212A}xFOO and \u{212A} FOO\n";
        let request = GrepRequest { whole_word: true, ..folded_literal("foo") };
        let file =
            grep_text("word.ts", doc, &request, &IndexLimits::DEFAULT).expect("search should run");
        assert_eq!(file.matches.len(), 1, "only the standalone FOO is a whole word");
        let found = &file.matches[0];
        assert_eq!(&doc[found.start..found.end], "FOO");
        assert!(found.start > 10, "the second FOO, not the one glued to the x");
    }

    #[test]
    fn the_needle_may_be_the_one_carrying_the_odd_capital() {
        // The same defect wearing the other hat: the user pastes a KELVIN SIGN
        // into the search box and the document holds a plain `k`.
        let doc = "a lowercase k lives here\n";
        let file = grep_text("needle.ts", doc, &folded_literal("\u{212A}"), &IndexLimits::DEFAULT)
            .expect("search should run");
        assert_eq!(file.matches.len(), 1);
        assert_eq!(file.matches[0].text, "k");
        assert_eq!(&doc[file.matches[0].start..file.matches[0].end], "k");
    }

    #[test]
    fn every_bmp_code_point_matches_through_grep_with_a_span_on_the_original() {
        // The sweep the fold module already runs, run one level up — against the
        // function the product actually calls.
        //
        // Why the existing sweep could not have caught I5: it exercises
        // `parity_fold_mapped` alone, and `parity_fold_mapped` was correct. The
        // defect lived entirely in which fold `compile` and `search` chose, so
        // every fold test passed while the product missed the match. A sweep
        // that never crosses the boundary it is guarding proves the primitive,
        // not the behaviour, and this file is where the behaviour is.
        //
        // Each code point is placed inside a document and searched for by its
        // LOWERCASE, so the assertion is "the product folds it", and the span is
        // checked against the original bytes, so the assertion is also "and it
        // says where it really is".
        let mut folding = 0usize;
        let mut width_changing = 0usize;
        let mut doc = String::new();
        for code in 0u32..=0xFFFF {
            let Some(ch) = char::from_u32(code) else { continue };
            let lower: Vec<char> = ch.to_lowercase().collect();
            let expected = match lower.as_slice() {
                [single] if *single != ch && !crate::fold::UNFOLDED_UNTIL_NODE_HAS_UNICODE_18.contains(&ch) => *single,
                _ => ch,
            };
            doc.clear();
            doc.push('<');
            doc.push(ch);
            doc.push_str("> NEEDLE\n");

            let request = folded_literal(&expected.to_string());
            let file = grep_text("sweep.ts", &doc, &request, &IndexLimits::DEFAULT)
                .unwrap_or_else(|error| panic!("U+{code:04X} refused: {error:?}"));
            let span = (1usize, 1 + ch.len_utf8());
            assert!(
                file.matches.iter().any(|found| (found.start, found.end) == span),
                "U+{code:04X} folded to U+{:04X} but no match spans {span:?}: {:?}",
                expected as u32,
                file.matches.iter().map(|found| (found.start, found.end)).collect::<Vec<_>>(),
            );

            // The trailing word, whose offset every one of the 26 moves.
            let trailing = grep_text("sweep.ts", &doc, &folded_literal("needle"), &IndexLimits::DEFAULT)
                .unwrap_or_else(|error| panic!("U+{code:04X} refused: {error:?}"));
            let found = trailing
                .matches
                .iter()
                .find(|found| doc.get(found.start..found.end) == Some("NEEDLE"))
                .unwrap_or_else(|| {
                    panic!("U+{code:04X} lost the trailing NEEDLE: {:?}", trailing.matches)
                });
            assert_eq!(found.start, 3 + ch.len_utf8(), "U+{code:04X} misplaced the trailing word");
            assert_eq!(found.text, "NEEDLE");

            if expected == ch {
                continue;
            }
            folding += 1;
            if expected.len_utf8() != ch.len_utf8() {
                width_changing += 1;
            }
        }
        // Pinned so the sweep cannot be quietly narrowed into passing: the
        // numbers are the incumbent's, and 26 is the set this defect was made
        // of.
        assert_eq!(folding, 1180, "grep no longer folds the incumbent's 1,180");
        assert_eq!(width_changing, 26, "the width-changing set is no longer the pinned 26");
    }

    #[test]
    fn include_selects_and_exclude_overrides_it() {
        let mut fixture = Fixture::new("filters");
        fixture
            .write("src/a.rs", b"needle\n")
            .write("src/a.test.rs", b"needle\n")
            .write("docs/a.md", b"needle\n")
            .write(".github/ci.yml", b"needle\n");

        let all = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(all.files.len(), 4, "no filters searches everything");

        let included = GrepRequest { include: vec!["src/**".to_owned()], ..literal("needle") };
        let report = fixture.grep(&included, &IndexLimits::DEFAULT);
        assert_eq!(
            report.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(),
            ["src/a.rs", "src/a.test.rs"]
        );
        assert_eq!(report.files_skipped, 0, "a filtered path was never a candidate");

        let refined = GrepRequest {
            include: vec!["src/**".to_owned()],
            exclude: vec!["**/*.test.rs".to_owned()],
            ..literal("needle")
        };
        assert_eq!(only(&fixture.grep(&refined, &IndexLimits::DEFAULT)).path, "src/a.rs");

        let dotted = GrepRequest { include: vec!["**/*.yml".to_owned()], ..literal("needle") };
        assert_eq!(
            only(&fixture.grep(&dotted, &IndexLimits::DEFAULT)).path,
            ".github/ci.yml",
            "a read-only filter must be able to see into a dot directory"
        );
    }

    #[test]
    fn the_per_file_cap_marks_the_file_and_leaves_the_report_complete() {
        let mut fixture = Fixture::new("per-file-cap");
        fixture.write("a.txt", b"x x x x x x x x x x\n").write("b.txt", b"x\n");

        let capped = GrepRequest { max_matches_per_file: Some(3), ..literal("x") };
        let report = fixture.grep(&capped, &IndexLimits::DEFAULT);

        assert!(!report.truncated, "the global budget was never in play");
        assert_eq!(report.total_matches, 4);
        assert_eq!(report.files[0].matches.len(), 3);
        assert!(report.files[0].truncated);
        assert!(!report.files[1].truncated, "the second file is complete");
    }

    #[test]
    fn the_global_cap_marks_the_report_and_stops_the_search() {
        let mut fixture = Fixture::new("global-cap");
        fixture.write("a.txt", b"x x x x\n").write("b.txt", b"x x x x\n").write("c.txt", b"x x\n");

        let capped = GrepRequest { max_matches: Some(5), ..literal("x") };
        let report = fixture.grep(&capped, &IndexLimits::DEFAULT);

        assert!(report.truncated);
        assert_eq!(report.total_matches, 5);
        assert_eq!(report.files_searched, 2, "the third file was never opened");
        assert!(!report.files[0].truncated);
        assert!(report.files[1].truncated, "the file the budget ran out inside is incomplete");
    }

    #[test]
    fn a_request_cannot_raise_either_cap_above_the_envelope() {
        let mut fixture = Fixture::new("envelope");
        let line = "x ".repeat(40);
        for index in 0..5 {
            fixture.write(&format!("file{index}.txt"), line.as_bytes());
        }

        let greedy = GrepRequest {
            max_matches: Some(9999),
            max_matches_per_file: Some(9999),
            ..literal("x")
        };
        let report = fixture.grep(&greedy, &IndexLimits::TINY);

        assert_eq!(report.files[0].matches.len(), IndexLimits::TINY.max_matches_per_file);
        assert_eq!(report.total_matches, IndexLimits::TINY.max_search_matches);
        assert!(report.files[0].truncated, "the per-file cap held at the envelope's value");
        assert!(report.truncated, "so did the global one");
        assert_eq!(report.files_searched, 4, "the fifth file had no budget left to search");
    }

    #[test]
    fn a_binary_file_is_skipped_and_counted_without_an_error() {
        let mut fixture = Fixture::new("binary");
        fixture.write("logo.png", b"\x89PNG\x00\x00needle\x00\x00").write("a.txt", b"needle\n");

        let report = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(report.files_skipped, 1);
        assert_eq!(report.files_searched, 1);
        assert_eq!(only(&report).path, "a.txt");
        assert!(report.errors.is_empty(), "a skipped binary is policy, not a failure");

        // With the sniff off, the same file is refused by the strict decoder
        // instead — skipped either way, but recorded.
        let insistent = GrepRequest { skip_binary: false, ..literal("needle") };
        let report = fixture.grep(&insistent, &IndexLimits::DEFAULT);
        assert_eq!(report.files_skipped, 1);
        assert_eq!(report.errors.len(), 1);
        assert!(report.errors[0].contains("logo.png"), "{:?}", report.errors);
    }

    #[test]
    fn an_undecodable_file_is_recorded_and_the_pass_continues() {
        let mut fixture = Fixture::new("undecodable");
        fixture
            .write("a-broken.txt", b"needle here \xc3\x28 and more text to dilute the sniff")
            .write("b-fine.txt", b"needle\n");

        let report = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(report.files_skipped, 1);
        assert_eq!(report.files_searched, 1);
        assert_eq!(only(&report).path, "b-fine.txt", "the later file was still searched");
        assert_eq!(report.errors.len(), 1);
        assert!(report.errors[0].contains("a-broken.txt"), "{:?}", report.errors);
    }

    #[test]
    fn a_vanished_file_is_reported_rather_than_aborting_the_search() {
        let mut fixture = Fixture::new("vanished");
        fixture.write("b.txt", b"needle\n").claim("a-gone.txt", |_| {});

        let report = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(report.total_matches, 1);
        assert_eq!(report.files_skipped, 1);
        assert_eq!(report.errors.len(), 1);
        assert!(report.errors[0].starts_with("read_failed"), "{:?}", report.errors);
    }

    #[test]
    fn links_and_oversized_files_are_skipped_by_policy() {
        let mut fixture = Fixture::new("policy");
        fixture
            .write("real.txt", b"needle\n")
            .claim("link", |entry| entry.is_link = true)
            .claim("huge.log", |entry| entry.identity.size = 64 * 1024 * 1024)
            .claim("already-skipped.bin", |entry| entry.content_skipped = true);

        let report = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(report.files_searched, 1);
        assert_eq!(report.files_skipped, 3);
        assert!(report.errors.is_empty(), "none of the three was read at all");
    }

    #[test]
    fn context_lines_clamp_at_the_first_and_last_line() {
        let mut fixture = Fixture::new("context");
        fixture.write("a.txt", b"one\ntwo\nthree\nfour\nfive\n");
        let limits = IndexLimits::DEFAULT;

        let head = fixture.grep(&GrepRequest { context_lines: 2, ..literal("one") }, &limits);
        let found = &only(&head).matches[0];
        assert!(found.before.is_empty(), "nothing precedes the first line");
        assert_eq!(found.after, ["two", "three"]);

        let tail = fixture.grep(&GrepRequest { context_lines: 2, ..literal("five") }, &limits);
        let found = &only(&tail).matches[0];
        assert_eq!(found.before, ["three", "four"]);
        assert!(found.after.is_empty(), "nothing follows the last line");

        let middle = fixture.grep(&GrepRequest { context_lines: 1, ..literal("three") }, &limits);
        let found = &only(&middle).matches[0];
        assert_eq!(found.before, ["two"]);
        assert_eq!(found.after, ["four"]);
    }

    #[test]
    fn a_column_counts_characters_so_unicode_does_not_shift_it() {
        let mut fixture = Fixture::new("unicode");
        fixture.write("ünïcode/файл-测试.rs", "αβγ needle\n".as_bytes());

        let report = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        let file = only(&report);
        assert_eq!(file.path, "ünïcode/файл-测试.rs", "the report echoes the catalog's spelling");
        let found = &file.matches[0];
        assert_eq!(found.start, 7, "byte offset counts the three two-byte letters");
        assert_eq!(found.column, 5, "a byte-naive column would say 8");
        assert_eq!(found.line, 1);
    }

    #[test]
    fn a_pathological_match_is_clipped_on_a_character_boundary() {
        let mut fixture = Fixture::new("clip");
        let line = "你".repeat(500);
        fixture.write("wide.txt", line.as_bytes());

        let report = fixture.grep(&regex("你+"), &IndexLimits::DEFAULT);
        let found = &only(&report).matches[0];
        assert_eq!(found.end - found.start, 1500, "the span states the real length");
        assert_eq!(found.text.len(), 399, "400 would split a three-byte character");
        assert_eq!(found.text.chars().count(), 133);
        assert!(line.starts_with(&found.text), "the clip is a prefix, with nothing appended");
    }

    #[test]
    fn two_runs_over_one_tree_produce_identical_reports() {
        let mut fixture = Fixture::new("deterministic");
        for index in 0..12 {
            fixture.write(&format!("dir{}/file{index}.txt", index % 3), b"needle needle\n");
        }
        let request = GrepRequest { context_lines: 1, ..literal("needle") };

        let first = fixture.grep(&request, &IndexLimits::DEFAULT);
        let second = fixture.grep(&request, &IndexLimits::DEFAULT);
        assert_eq!(first, second);
        assert_eq!(
            serde_json::to_string(&first).expect("serialize"),
            serde_json::to_string(&second).expect("serialize")
        );

        let paths: Vec<&str> = first.files.iter().map(|file| file.path.as_str()).collect();
        let sorted: BTreeSet<&str> = paths.iter().copied().collect();
        assert_eq!(paths, sorted.into_iter().collect::<Vec<_>>(), "path order, every run");
    }

    #[test]
    fn an_empty_catalog_yields_an_empty_report_rather_than_an_error() {
        let fixture = Fixture::new("empty");
        let report = fixture.grep(&literal("needle"), &IndexLimits::DEFAULT);
        assert_eq!(report, GrepReport::default());
        assert!(!report.truncated, "nothing was hidden, there was nothing to hide");
    }

    #[test]
    fn a_catalog_entry_that_escapes_the_root_is_refused_before_it_is_read() {
        let mut fixture = Fixture::new("escape");
        // Written inside the test's own temp tree but outside the search root,
        // so the refusal is what keeps it unread.
        let outside = fixture.root().join("outside.txt");
        fixture.write("root/inside.txt", b"needle\n");
        fs::write(&outside, b"needle\n").expect("write the file that must stay unread");

        let root = fixture.root().join("root");
        let claiming = |path: &str| {
            let mut catalog = Catalog::new("root");
            catalog.insert(FileEntry {
                path: path.to_owned(),
                identity: FileIdentity { size: 7, modified_ms: None, sha256: None },
                is_dir: false,
                is_link: false,
                content_skipped: false,
            });
            catalog
        };
        let search = |path: &str| {
            grep_catalog(&root, &claiming(path), &literal("needle"), &IndexLimits::DEFAULT)
        };

        let error = search("../outside.txt").expect_err("a traversal entry must be refused");
        assert_eq!(error.code, IndexErrorCode::PathInvalid);
        assert!(error.code.is_caller_fixable());
        assert!(outside.exists(), "the refusal happened instead of a read, not after one");

        for hostile in ["", "/etc/passwd", "a//b.txt", "a/../b.txt", "./a.txt", "a/"] {
            let error = search(hostile).expect_err(hostile);
            assert_eq!(error.code, IndexErrorCode::PathInvalid, "{hostile}");
        }

        // A drive-qualified entry is a prefix component on Windows, where
        // `PathBuf::push` would throw the root away; on Unix `C:` is an
        // ordinary file name that escapes nothing.
        let drive = search("C:/Windows/win.ini");
        if cfg!(windows) {
            assert_eq!(drive.expect_err("drive prefix").code, IndexErrorCode::PathInvalid);
        } else {
            assert_eq!(drive.expect("an ordinary name").total_matches, 0);
        }
    }

    #[test]
    fn a_missing_root_is_one_refusal_rather_than_one_error_per_entry() {
        let fixture = Fixture::new("root-missing");
        let absent = fixture.root().join("no-such-dir");
        let error = grep_catalog(&absent, &Catalog::new("w"), &literal("x"), &IndexLimits::DEFAULT)
            .expect_err("a missing root must refuse");
        assert_eq!(error.code, IndexErrorCode::RootMissing);
    }

    #[test]
    fn a_malformed_needle_or_filter_is_a_caller_fixable_refusal() {
        let root = Fixture::new("malformed");
        let call = |request: &GrepRequest| {
            grep_catalog(root.root(), &Catalog::new("w"), request, &IndexLimits::DEFAULT)
                .expect_err("this request must be refused")
        };

        assert_eq!(call(&literal("")).code, IndexErrorCode::MalformedQuery);
        assert_eq!(call(&regex("")).code, IndexErrorCode::MalformedQuery);
        assert_eq!(call(&regex("a(b")).code, IndexErrorCode::MalformedQuery);
        assert_eq!(call(&regex("[z-a]")).code, IndexErrorCode::MalformedQuery);

        let bad_filter = GrepRequest { include: vec!["src/[a".to_owned()], ..literal("x") };
        let error = call(&bad_filter);
        assert_eq!(error.code, IndexErrorCode::MalformedQuery);
        assert!(error.detail.contains("src/[a"), "the refusal quotes the caller's own filter");

        let too_many = GrepRequest {
            include: vec!["*".to_owned(); IndexLimits::TINY.max_ignore_rules + 1],
            ..literal("x")
        };
        let error = grep_catalog(root.root(), &Catalog::new("w"), &too_many, &IndexLimits::TINY)
            .expect_err("more filters than the envelope allows");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
    }

    #[test]
    fn grep_text_searches_a_buffer_and_honours_the_same_filters() {
        let request = GrepRequest { context_lines: 1, ..literal("needle") };
        let file = grep_text("buffer.rs", "one\nneedle\nthree\n", &request, &IndexLimits::DEFAULT)
            .expect("search should run");
        assert_eq!(file.path, "buffer.rs");
        assert_eq!((file.matches[0].line, file.matches[0].column), (2, 1));
        assert_eq!(file.matches[0].before, ["one"]);
        assert_eq!(file.matches[0].after, ["three"]);

        let filtered = GrepRequest { exclude: vec!["**/*.rs".to_owned()], ..literal("needle") };
        let file = grep_text("buffer.rs", "needle", &filtered, &IndexLimits::DEFAULT)
            .expect("an excluded path is not an error");
        assert!(file.matches.is_empty() && !file.truncated);
    }

    #[test]
    fn grep_text_refuses_a_document_over_the_content_index_bound() {
        let oversize = "x".repeat(IndexLimits::TINY.max_indexed_file_bytes as usize + 1);
        let error = grep_text("big.txt", &oversize, &literal("x"), &IndexLimits::TINY)
            .expect_err("an oversize buffer must be refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert_eq!(error.path.as_deref(), Some("big.txt"));

        // The same file inside a catalog is skipped and counted instead: one
        // hostile file must not cost the caller the rest of the workspace.
        let mut fixture = Fixture::new("oversize");
        fixture.write("big.txt", oversize.as_bytes()).write("small.txt", b"x\n");
        let report = fixture.grep(&literal("x"), &IndexLimits::TINY);
        assert_eq!(report.files_skipped, 1);
        assert_eq!(only(&report).path, "small.txt");
    }

    #[test]
    fn the_wire_shape_is_tagged_and_camel_cased() {
        let request = GrepRequest {
            needle: GrepNeedle::Regex {
                pattern: "a+".to_owned(),
                case_insensitive: true,
                multi_line: true,
            },
            max_matches_per_file: Some(2),
            context_lines: 1,
            ..GrepRequest::default()
        };
        let json = serde_json::to_string(&request).expect("serialize");
        assert!(json.contains(r#""kind":"regex""#), "{json}");
        assert!(json.contains(r#""caseInsensitive":true"#), "{json}");
        assert!(json.contains(r#""maxMatchesPerFile":2"#), "{json}");
        let back: GrepRequest = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, request);

        // A caller that sends only what it cares about gets the documented
        // defaults for the rest.
        let sparse: GrepRequest =
            serde_json::from_str(r#"{"needle":{"kind":"literal","text":"x"}}"#).expect("sparse");
        assert_eq!(sparse, literal("x"));
        assert!(sparse.skip_binary);

        // A request with no needle at all deserializes, then refuses loudly.
        let headless: GrepRequest = serde_json::from_str("{}").expect("empty object");
        let error = grep_text("a.txt", "x", &headless, &IndexLimits::DEFAULT)
            .expect_err("the default needle must be refused");
        assert_eq!(error.code, IndexErrorCode::MalformedQuery);
    }

    #[test]
    fn a_report_round_trips_through_json() {
        let mut fixture = Fixture::new("round-trip");
        fixture.write("a.txt", b"one\nneedle\n").write("b.png", b"\x00\x01needle");
        let request = GrepRequest { context_lines: 1, ..literal("needle") };

        let report = fixture.grep(&request, &IndexLimits::DEFAULT);
        let json = serde_json::to_string(&report).expect("serialize");
        assert!(json.contains(r#""filesSkipped":1"#), "{json}");
        assert!(json.contains(r#""totalMatches":1"#), "{json}");
        let back: GrepReport = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, report);
    }

    #[test]
    fn an_adversarial_pattern_is_bounded_rather_than_hanging() {
        // The shape that makes a backtracking engine run for hours. The kernel
        // is an NFA simulation, so this terminates; whether it terminates by
        // finishing or by spending its step budget, the report says which.
        let subject = format!("{}!", "a".repeat(4000));
        let request = regex("(a+)+b");
        let file = grep_text("hostile.txt", &subject, &request, &IndexLimits::DEFAULT)
            .expect("a bounded engine must answer");
        assert!(file.matches.is_empty(), "there is no `b` to match");

        let mut fixture = Fixture::new("adversarial");
        fixture.write("hostile.txt", subject.as_bytes());
        let report = fixture.grep(&request, &IndexLimits::DEFAULT);
        assert_eq!(report.files_searched, 1);
        assert!(report.total_matches == 0);
    }
}

/// Translates byte offsets into UTF-16 code-unit offsets in one forward pass.
///
/// The naive conversion — `text[..offset].encode_utf16().count()` per match —
/// re-walks the document from byte zero every time, so a file with a thousand
/// hits costs a thousand partial scans. Matches are produced in increasing
/// order, so a cursor that only ever moves forward converts the whole file in a
/// single pass.
///
/// It tolerates a backwards request by restarting rather than by panicking or
/// by returning a stale answer: a coordinate that is silently too small is the
/// failure mode this whole type exists to prevent, so if the ordering
/// assumption is ever broken the cost is a slow answer, not a wrong one.
#[derive(Debug, Default)]
struct Utf16Cursor {
    byte: usize,
    utf16: usize,
}

impl Utf16Cursor {
    fn new() -> Self {
        Self::default()
    }

    /// The UTF-16 offset at `byte`, which must sit on a character boundary.
    fn at(&mut self, text: &str, byte: usize) -> usize {
        if byte < self.byte {
            self.byte = 0;
            self.utf16 = 0;
        }
        if byte > self.byte {
            // `get` rather than indexing: a caller that hands over a non-boundary
            // offset gets a conservative recount instead of a panic in a search.
            match text.get(self.byte..byte) {
                Some(slice) => {
                    self.utf16 += slice.encode_utf16().count();
                    self.byte = byte;
                }
                None => {
                    self.utf16 = text.get(..byte).map(|slice| slice.encode_utf16().count())
                        .unwrap_or(self.utf16);
                    self.byte = byte;
                }
            }
        }
        self.utf16
    }
}

#[cfg(test)]
mod utf16_cursor_tests {
    use super::*;

    #[test]
    fn ascii_offsets_are_unchanged() {
        let mut cursor = Utf16Cursor::new();
        let text = "hello world";
        assert_eq!(cursor.at(text, 0), 0);
        assert_eq!(cursor.at(text, 6), 6);
        assert_eq!(cursor.at(text, 11), 11);
    }

    #[test]
    fn multi_byte_characters_shrink_the_offset() {
        let mut cursor = Utf16Cursor::new();
        // "é" is 2 bytes and 1 UTF-16 unit; "日" is 3 bytes and 1 unit.
        let text = "é日x";
        assert_eq!(cursor.at(text, 2), 1);
        assert_eq!(cursor.at(text, 5), 2);
        assert_eq!(cursor.at(text, 6), 3);
    }

    #[test]
    fn astral_characters_take_two_units() {
        let mut cursor = Utf16Cursor::new();
        // "😀" is 4 bytes, 1 scalar value, and 2 UTF-16 units. This is the case
        // where the scalar column and the JavaScript column disagree.
        let text = "😀x";
        assert_eq!(cursor.at(text, 4), 2);
        assert_eq!(cursor.at(text, 5), 3);
    }

    #[test]
    fn the_cursor_matches_a_full_recount_at_every_boundary() {
        let text = "aé日😀b𝕳c ünïcödé 🎉🎉 end";
        let mut cursor = Utf16Cursor::new();
        for (offset, _) in text.char_indices().chain(std::iter::once((text.len(), ' '))) {
            let expected = text[..offset].encode_utf16().count();
            assert_eq!(cursor.at(text, offset), expected, "at byte {offset}");
        }
    }

    #[test]
    fn a_backwards_request_restarts_rather_than_lying() {
        let text = "😀😀😀";
        let mut cursor = Utf16Cursor::new();
        assert_eq!(cursor.at(text, 8), 4);
        assert_eq!(cursor.at(text, 4), 2);
        assert_eq!(cursor.at(text, 12), 6);
    }
}

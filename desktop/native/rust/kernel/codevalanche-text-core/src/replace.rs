//! Search-and-replace, where the refusals are the feature.
//!
//! This is the Rust incumbent-replacement for the product's string-edit path:
//! an agent supplies an old string and a new string for a file it cannot see,
//! and the kernel decides whether that pair addresses one unambiguous region.
//! A replace that silently picks the first of four matches is how an agent
//! corrupts a file it never read, so the default [`Occurrence::OnlyOne`]
//! refuses anything but a unique hit, and the short-needle guard refuses the
//! two-character needle that is unique only by luck.
//!
//! ## The three ways this module says no
//!
//! * **Ambiguity.** More matches than the occurrence selector permits is
//!   [`crate::TextErrorCode::AmbiguousMatch`], carrying the count and the first
//!   three line numbers so the caller can lengthen the needle instead of
//!   guessing.
//! * **Under-specification.** A literal needle shorter than
//!   [`ReplaceRequest::min_literal_len`] characters is
//!   [`crate::TextErrorCode::NeedleTooShort`] before the document is even
//!   scanned.
//! * **Incomplete knowledge.** When the underlying scan stopped at its match
//!   cap, any selector whose answer depends on having seen every match — `all`,
//!   `last`, and the uniqueness proof `onlyOne` needs — fails with
//!   [`crate::TextErrorCode::LimitExceeded`]. Replacing a partial set is the
//!   difference between a correct tool and a data-loss tool.
//!
//! ## Planning is separate from applying
//!
//! [`plan_replace`] computes byte-addressed edits and stops. Nothing is
//! written, nothing is even concatenated. The workspace kernel takes that plan,
//! checks each span against the permission grant the agent is operating under,
//! and only then calls [`apply_edits`]. Fusing the two would mean the only way
//! to find out what an edit touches is to have already performed it.

use serde::{Deserialize, Serialize};

use crate::error::{TextError, TextErrorCode, TextResult};
use crate::limits::TextLimits;
use crate::lines::LineIndex;
use crate::normalize::{leading_whitespace, reindent_block};
use crate::search::{compile_regex, literal, Match, RegexOptions, SearchOptions};
use crate::span::ByteSpan;

/// Shortest literal needle accepted unless the caller says otherwise.
///
/// Three characters is not a claim that three is safe; it is the point below
/// which a needle is almost never what the caller meant. `if`, `(`, and `x`
/// occur everywhere in source, and an agent that asks to replace one of them
/// has confused a token with a location.
pub const DEFAULT_MIN_LITERAL_LEN: usize = 3;

/// How many matches per error detail get their line number quoted.
///
/// Three is enough for a human to recognise which occurrence they meant and
/// short enough that a needle matching ten thousand times does not produce an
/// error message larger than the file.
const AMBIGUITY_SAMPLE: usize = 3;

// ---------------------------------------------------------------------------
// Request shapes
// ---------------------------------------------------------------------------

/// Which occurrence (or occurrences) the caller is addressing.
///
/// The wire form is adjacently tagged — `{"kind":"nth","value":3}` — rather
/// than internally tagged, because `nth` carries a number and an internally
/// tagged enum cannot hold a scalar payload. Every unit variant still
/// serialises as the bare `{"kind":"first"}` a TypeScript caller expects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum Occurrence {
    /// The leftmost match. Safe under a capped scan: the first match of a
    /// prefix is the first match of the whole document.
    First,
    /// The rightmost match. Refused when the scan was capped, because the last
    /// match of a prefix is not the last match of the document.
    Last,
    /// Every match. Refused when the scan was capped, for the same reason and
    /// with worse consequences.
    All,
    /// The `n`-th match, **1-based**. `Nth(0)` is
    /// [`crate::TextErrorCode::OutOfRange`]: there is no zeroth occurrence, and
    /// silently reading it as "the first" would make an off-by-one in the
    /// caller invisible.
    Nth(usize),
    /// Exactly one match, or nothing happens. This is the default because it is
    /// the only selector that cannot be wrong about which region it edited.
    #[default]
    OnlyOne,
}

/// What to look for.
///
/// Adjacently tagged for the same reason as [`Occurrence`]: the payload is a
/// string, which an internally tagged enum cannot carry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum Needle {
    /// An exact byte sequence, subject to the tolerances in
    /// [`ReplaceRequest::search`]. The replacement is used verbatim; `$` has no
    /// meaning here, because a literal replace that reinterprets the caller's
    /// text is not a literal replace.
    Literal(String),
    /// A pattern compiled by [`crate::search::regex`]. The replacement is a
    /// template — see [`ReplaceRequest::replacement`].
    Regex(String),
}

/// One replace instruction, complete enough to be replayed from a log.
///
/// Every tolerance is off and the strictest selector is on by default, so a
/// request deserialised from `{"needle":…,"replacement":…}` behaves the way a
/// reviewer would assume when they read only those two fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplaceRequest {
    /// What to find.
    pub needle: Needle,
    /// What to put there. For [`Needle::Literal`] this is inserted verbatim.
    /// For [`Needle::Regex`] it is a template in which `$0`..`$9` expand to
    /// capture groups and `$$` is a literal dollar; any other use of `$` is
    /// [`crate::TextErrorCode::MalformedPattern`], because a bare `$` in a
    /// template is a typo far more often than it is intent.
    pub replacement: String,
    /// Which match to act on.
    pub occurrence: Occurrence,
    /// Literal-search tolerances. Only [`SearchOptions::max_matches`] is
    /// consulted for a [`Needle::Regex`]; case, whitespace tolerance and
    /// line-anchoring for a regex come from [`ReplaceRequest::regex`] and the
    /// pattern itself.
    pub search: SearchOptions,
    /// Regex compilation switches, ignored for a [`Needle::Literal`].
    pub regex: RegexOptions,
    /// Shortest literal needle, in **characters**, that will be accepted.
    ///
    /// Characters rather than bytes: a two-character Cyrillic needle is four
    /// bytes and no more unique than a two-character ASCII one, and a rule that
    /// counts bytes would quietly admit it.
    pub min_literal_len: usize,
    /// Re-indent the replacement to the match's own leading whitespace when the
    /// match starts at a line beginning. Off by default; an indentation rewrite
    /// nobody asked for is still a rewrite.
    pub preserve_indent: bool,
}

impl Default for ReplaceRequest {
    /// An empty literal needle and the strictest selector.
    ///
    /// The default request is deliberately unusable: it fails with
    /// [`crate::TextErrorCode::NeedleTooShort`]. A `Default` that would happily
    /// edit a document is a footgun for anyone who builds a request with
    /// struct-update syntax and forgets a field.
    fn default() -> Self {
        Self {
            needle: Needle::Literal(String::new()),
            replacement: String::new(),
            occurrence: Occurrence::OnlyOne,
            search: SearchOptions::default(),
            regex: RegexOptions::default(),
            min_literal_len: DEFAULT_MIN_LITERAL_LEN,
            preserve_indent: false,
        }
    }
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

/// One byte-addressed splice: cut `span`, insert `replacement`.
///
/// This is the only currency [`apply_edits`] accepts, and it is deliberately
/// free of any memory of how it was derived. A permission checker asked to
/// approve "replace `foo` everywhere" has to re-derive the spans; asked to
/// approve a list of spans, it can decide.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceEdit {
    pub span: ByteSpan,
    pub replacement: String,
}

impl ReplaceEdit {
    /// Builds an edit without validating it.
    ///
    /// Validation belongs to [`apply_edits`], which sees the whole batch and is
    /// therefore the only place that can decide whether two spans collide.
    /// Checking here as well would let a caller believe a constructed edit is
    /// safe on its own.
    #[inline]
    pub fn new(span: ByteSpan, replacement: impl Into<String>) -> Self {
        Self { span, replacement: replacement.into() }
    }
}

/// The finished document plus the receipt for how it got that way.
///
/// `edits` is retained after application so a caller can log exactly which
/// bytes moved without re-running the search against a document that has since
/// changed underneath it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceOutcome {
    pub text: String,
    pub edits: Vec<ReplaceEdit>,
    pub replaced: usize,
    /// True when the underlying scan stopped at its match cap, so occurrences
    /// beyond the ones listed may exist. Only reachable for selectors whose
    /// answer a capped scan can still prove — [`Occurrence::First`] and
    /// [`Occurrence::Nth`]; the rest refuse outright.
    pub truncated: bool,
}

/// A human-reviewable before/after for one planned edit.
///
/// The two strings cover whole lines rather than the matched bytes alone,
/// because a diff of `"x"` against `"y"` tells a reviewer nothing about where
/// it landed. `span` still addresses the exact match, so a UI can highlight it
/// inside `before`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacePreview {
    /// 1-based line on which the match starts.
    pub line: usize,
    pub before: String,
    pub after: String,
    pub span: ByteSpan,
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/// Works out which bytes would change, and touches nothing.
///
/// Separate from [`apply_edits`] on purpose: the workspace kernel has to
/// validate every span against the permission grant the calling agent holds
/// *before* a single byte is written, and it can only do that if the plan
/// exists as a value. Fusing plan and apply would mean the cheapest way to
/// learn what an edit touches is to perform it.
///
/// The returned plan is always safe to apply as-is: every selector whose
/// correctness depends on having enumerated all matches refuses here rather
/// than handing back a partial list. The refusals are
/// [`crate::TextErrorCode::NeedleTooShort`],
/// [`crate::TextErrorCode::NoMatch`], [`crate::TextErrorCode::AmbiguousMatch`],
/// [`crate::TextErrorCode::OutOfRange`],
/// [`crate::TextErrorCode::MalformedPattern`], and
/// [`crate::TextErrorCode::LimitExceeded`].
pub fn plan_replace(
    subject: &str,
    request: &ReplaceRequest,
    limits: &TextLimits,
) -> TextResult<Vec<ReplaceEdit>> {
    Ok(build_plan(subject, request, limits)?.edits)
}

/// Splices a batch of edits into `subject`, or refuses the whole batch.
///
/// The batch is validated before anything is assembled, and it is all-or-
/// nothing: a partially applied batch is a corrupted file with no record of how
/// far it got. Validation covers four things — spans inside the document, spans
/// on UTF-8 character boundaries ([`crate::TextErrorCode::NotCharBoundary`]),
/// no two spans sharing a byte ([`crate::TextErrorCode::OverlappingEdits`],
/// naming both offending spans), and an output that still fits inside
/// [`TextLimits::max_document_bytes`].
///
/// Edits arrive in any order and are sorted by start offset, then consumed
/// right to left so that every offset is still valid when its edit is reached —
/// the classic in-place ordering, done into a fresh buffer so the cost stays
/// linear in the document rather than quadratic in the number of edits.
///
/// Two empty spans at the same offset are two insertions at one point, not a
/// conflict; they are ordered by their position in `edits` so the result is
/// reproducible.
pub fn apply_edits(
    subject: &str,
    edits: &[ReplaceEdit],
    limits: &TextLimits,
) -> TextResult<String> {
    limits.check_document(subject.len())?;
    if edits.len() > limits.max_matches {
        return Err(TextError::limit_exceeded(format!(
            "edit batch has {} edits, limit is {}",
            edits.len(),
            limits.max_matches
        )));
    }
    if edits.is_empty() {
        return Ok(subject.to_owned());
    }

    let mut order: Vec<usize> = (0..edits.len()).collect();
    order.sort_by_key(|&index| (edits[index].span.start, edits[index].span.end, index));

    let mut grown = subject.len();
    // The furthest byte any accepted edit reaches, and the span that reached
    // it. Comparing against the running maximum rather than the immediately
    // preceding span catches a short edit nested inside a long one, which
    // adjacent-pair comparison would walk straight past.
    let mut max_end = 0usize;
    let mut max_end_span = ByteSpan::EMPTY;
    let mut seen_any = false;

    for &index in &order {
        let edit = &edits[index];
        let span = edit.span;
        if span.start > span.end {
            return Err(TextError::out_of_range(format!("edit span {span} is reversed"))
                .at_offset(span.start));
        }
        if span.end > subject.len() {
            return Err(TextError::out_of_range(format!(
                "edit span {span} ends past the document, which is {} bytes",
                subject.len()
            ))
            .at_offset(span.end));
        }
        if !subject.is_char_boundary(span.start) {
            return Err(TextError::new(
                TextErrorCode::NotCharBoundary,
                format!("edit span {span} starts inside a UTF-8 character"),
            )
            .at_offset(span.start));
        }
        if !subject.is_char_boundary(span.end) {
            return Err(TextError::new(
                TextErrorCode::NotCharBoundary,
                format!("edit span {span} ends inside a UTF-8 character"),
            )
            .at_offset(span.end));
        }
        if seen_any && span.start < max_end {
            return Err(TextError::new(
                TextErrorCode::OverlappingEdits,
                format!("edit {max_end_span} overlaps edit {span}"),
            )
            .at_offset(span.start));
        }
        if !seen_any || span.end > max_end {
            max_end = span.end;
            max_end_span = span;
        }
        seen_any = true;

        grown = grown.saturating_sub(span.len()).checked_add(edit.replacement.len()).ok_or_else(
            || TextError::limit_exceeded("replacement lengths overflow a usize".to_string()),
        )?;
    }

    if grown > limits.max_document_bytes {
        return Err(TextError::limit_exceeded(format!(
            "applying {} edits would produce {grown} bytes, limit is {}",
            edits.len(),
            limits.max_document_bytes
        )));
    }

    // Right to left: each step consumes the tail that is still untouched, so
    // the offsets of every edit further left remain the offsets they were
    // computed against. The pieces come out reversed and are emitted in
    // reverse, which keeps the whole assembly O(document + edits).
    let mut pieces: Vec<&str> = Vec::with_capacity(edits.len() * 2 + 1);
    let mut tail = subject.len();
    for &index in order.iter().rev() {
        let edit = &edits[index];
        pieces.push(&subject[edit.span.end..tail]);
        pieces.push(&edit.replacement);
        tail = edit.span.start;
    }
    pieces.push(&subject[..tail]);

    let mut out = String::with_capacity(grown);
    for piece in pieces.iter().rev() {
        out.push_str(piece);
    }
    Ok(out)
}

/// Plans and applies in one call, for callers with no permission gate to run.
///
/// Identical to [`plan_replace`] followed by [`apply_edits`]; the only thing it
/// adds is [`ReplaceOutcome::truncated`], which [`plan_replace`]'s return type
/// has nowhere to put.
pub fn replace(
    subject: &str,
    request: &ReplaceRequest,
    limits: &TextLimits,
) -> TextResult<ReplaceOutcome> {
    let plan = build_plan(subject, request, limits)?;
    let text = apply_edits(subject, &plan.edits, limits)?;
    let replaced = plan.edits.len();
    Ok(ReplaceOutcome { text, edits: plan.edits, replaced, truncated: plan.truncated })
}

/// The same plan, rendered as whole-line before/after pairs for review.
///
/// Built on top of the planner rather than beside it, so a preview can never
/// show one thing and [`replace`] do another — including the template
/// expansion and the indentation shift, which are exactly the parts a reviewer
/// most needs to see before approving.
pub fn preview(
    subject: &str,
    request: &ReplaceRequest,
    limits: &TextLimits,
) -> TextResult<Vec<ReplacePreview>> {
    let plan = build_plan(subject, request, limits)?;
    preview_edits(subject, &plan.edits, limits)
}

/// Renders an already-selected batch as the same whole-line before/after
/// pairs that [`preview`] returns.
///
/// The batch is validated with [`apply_edits`] before any slices are taken, so
/// spans, Unicode boundaries, collisions, and output limits have exactly one
/// definition for both application and review.
pub fn preview_edits(
    subject: &str,
    edits: &[ReplaceEdit],
    limits: &TextLimits,
) -> TextResult<Vec<ReplacePreview>> {
    let _ = apply_edits(subject, edits, limits)?;
    let index = LineIndex::build_unchecked(subject);
    let mut out = Vec::with_capacity(edits.len());
    for edit in edits {
        let region = affected_region(subject, &index, edit.span)?;
        let mut after = String::with_capacity((region.end - region.start) + edit.replacement.len());
        after.push_str(&subject[region.start..edit.span.start]);
        after.push_str(&edit.replacement);
        after.push_str(&subject[edit.span.end..region.end]);
        out.push(ReplacePreview {
            line: region.line + 1,
            before: subject[region.start..region.end].to_owned(),
            after,
            span: edit.span,
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

/// A plan plus the one fact the public plan type cannot carry.
struct Plan {
    edits: Vec<ReplaceEdit>,
    truncated: bool,
}

/// The whole-line window one edit is displayed in.
struct Region {
    /// 0-based line the match starts on.
    line: usize,
    start: usize,
    end: usize,
}

fn build_plan(subject: &str, request: &ReplaceRequest, limits: &TextLimits) -> TextResult<Plan> {
    limits.check_document(subject.len())?;
    if request.replacement.len() > limits.max_document_bytes {
        return Err(TextError::limit_exceeded(format!(
            "replacement is {} bytes, limit is {}",
            request.replacement.len(),
            limits.max_document_bytes
        )));
    }

    let (mut matches, mut truncated, templated) = match &request.needle {
        Needle::Literal(needle) => {
            check_literal_needle(needle, request.min_literal_len)?;
            let scan = literal::find_all_with(subject, needle, &request.search, limits)?;
            let complete = scan.is_complete();
            (scan.matches, !complete, false)
        }
        Needle::Regex(pattern) => {
            if pattern.is_empty() {
                return Err(TextError::new(
                    TextErrorCode::NeedleTooShort,
                    "an empty pattern matches at every position, which addresses nothing",
                ));
            }
            let compiled = compile_regex(pattern, &request.regex, limits)?;
            // Validated once, before the subject is scanned: a template that
            // names a group the pattern does not have is a caller bug whether
            // or not this particular document happens to match.
            check_template(&request.replacement, compiled.group_count())?;
            let scan = compiled.find_all(subject, limits)?;
            let complete = scan.is_complete();
            (scan.matches, !complete, true)
        }
    };

    // `SearchOptions::max_matches` is honoured for both needle kinds. The
    // literal engine applies it during the scan; the regex engine only knows
    // about `TextLimits::max_matches`, so the caller's tighter cap is applied
    // here and reported as a truncation rather than silently ignored.
    if matches.len() > request.search.max_matches {
        matches.truncate(request.search.max_matches);
        truncated = true;
    }

    let selected = select(subject, &matches, request.occurrence, truncated)?;

    let mut edits = Vec::with_capacity(selected.len());
    for found in selected {
        let matched = found.span.slice(subject).ok_or_else(|| {
            TextError::new(
                TextErrorCode::NotCharBoundary,
                format!("match {} does not land on character boundaries", found.span),
            )
            .at_offset(found.span.start)
        })?;
        let mut text = if templated {
            expand_template(&request.replacement, found, subject)
        } else {
            request.replacement.clone()
        };
        if request.preserve_indent && begins_line(subject, found.span.start) {
            text = reindent_block(&text, leading_whitespace(matched));
        }
        edits.push(ReplaceEdit { span: found.span, replacement: text });
    }

    Ok(Plan { edits, truncated })
}

/// Picks the matches the selector addresses, or explains why it cannot.
///
/// Every arm that could be wrong about its answer under a capped scan refuses
/// instead of guessing. `first` and `nth` survive truncation whenever the
/// match they name was actually enumerated, because a prefix of the match list
/// determines them; `last`, `all`, and the uniqueness proof do not.
fn select<'a>(
    subject: &str,
    matches: &'a [Match],
    occurrence: Occurrence,
    truncated: bool,
) -> TextResult<Vec<&'a Match>> {
    match occurrence {
        Occurrence::All => {
            if truncated {
                return Err(TextError::limit_exceeded(format!(
                    "the scan stopped at {} matches before reaching the end of the document; \
                     replacing all occurrences from a partial scan would leave the rest behind",
                    matches.len()
                )));
            }
            if matches.is_empty() {
                return Err(TextError::no_match("no occurrence of the needle"));
            }
            Ok(matches.iter().collect())
        }
        Occurrence::First => match matches.first() {
            Some(found) => Ok(vec![found]),
            None if truncated => Err(cap_hides_the_answer("first")),
            None => Err(TextError::no_match("no occurrence of the needle")),
        },
        Occurrence::Last => {
            if truncated {
                return Err(TextError::limit_exceeded(format!(
                    "the scan stopped at {} matches, so the rightmost occurrence is unknown; \
                     the last match of a prefix is not the last match of the document",
                    matches.len()
                )));
            }
            match matches.last() {
                Some(found) => Ok(vec![found]),
                None => Err(TextError::no_match("no occurrence of the needle")),
            }
        }
        Occurrence::Nth(0) => Err(TextError::out_of_range(
            "occurrence indices are 1-based; there is no zeroth occurrence",
        )),
        Occurrence::Nth(n) => match matches.get(n - 1) {
            Some(found) => Ok(vec![found]),
            None if truncated => Err(cap_hides_the_answer("nth")),
            None => Err(TextError::no_match(format!(
                "occurrence {n} was requested but the needle occurs {} time(s)",
                matches.len()
            ))),
        },
        Occurrence::OnlyOne => {
            if matches.len() >= 2 {
                return Err(ambiguity(subject, matches, truncated));
            }
            match matches.first() {
                Some(found) if !truncated => Ok(vec![found]),
                Some(_) => Err(TextError::limit_exceeded(
                    "the scan stopped at its match cap after one hit, so uniqueness cannot be \
                     proved; raise maxMatches or narrow the needle",
                )),
                None if truncated => Err(cap_hides_the_answer("onlyOne")),
                None => Err(TextError::no_match("no occurrence of the needle")),
            }
        }
    }
}

fn cap_hides_the_answer(selector: &str) -> TextError {
    TextError::limit_exceeded(format!(
        "the scan stopped at its match cap without enumerating a match, so `{selector}` cannot be \
         answered; \"not found\" and \"stopped looking\" are different results"
    ))
}

/// Builds the ambiguity refusal, quoting the count and the first three lines.
///
/// The line numbers are the whole point: an agent told only "4 matches" has to
/// re-read the file to disambiguate, while one told "lines 12, 40, 91" can
/// extend the needle with the surrounding context it already has.
fn ambiguity(subject: &str, matches: &[Match], truncated: bool) -> TextError {
    let index = LineIndex::build_unchecked(subject);
    let lines: Vec<String> = matches
        .iter()
        .take(AMBIGUITY_SAMPLE)
        .map(|found| index.line_at(found.span.start).map_or(1, |line| line + 1).to_string())
        .collect();
    let qualifier = if truncated { "at least " } else { "" };
    let error = TextError::ambiguous_match(format!(
        "found {qualifier}{} occurrences; first {} at line(s) {}; lengthen the needle until it is \
         unique, or name an occurrence explicitly",
        matches.len(),
        lines.len(),
        lines.join(", ")
    ));
    match matches.first().map(|found| found.span.start) {
        Some(offset) => error.at_offset(offset),
        None => error,
    }
}

/// Refuses a literal needle that is too short to be a location.
///
/// The count is over characters, not bytes, and an empty needle is refused
/// whatever `minimum` says: an empty needle matches at every boundary and at
/// none, so accepting it turns a no-op request into a whole-document rewrite.
fn check_literal_needle(needle: &str, minimum: usize) -> TextResult<()> {
    if needle.is_empty() {
        return Err(TextError::new(
            TextErrorCode::NeedleTooShort,
            "an empty needle addresses every position and none",
        ));
    }
    let length = needle.chars().count();
    if length < minimum {
        return Err(TextError::new(
            TextErrorCode::NeedleTooShort,
            format!(
                "literal needle is {length} character(s), minimum is {minimum}; a needle this \
                 short is unique only by accident"
            ),
        ));
    }
    Ok(())
}

/// Validates a regex replacement template against the pattern's group count.
///
/// A reference to a group the pattern does not declare is
/// [`crate::TextErrorCode::MalformedPattern`] rather than an empty expansion,
/// because `$2` against a one-group pattern is a mistake in the request, and
/// quietly deleting it produces output that looks deliberate. A bare `$` is
/// refused for the same reason: the caller who meant a dollar sign writes `$$`.
fn check_template(template: &str, group_count: usize) -> TextResult<()> {
    let mut chars = template.chars();
    let mut offset = 0usize;
    while let Some(ch) = chars.next() {
        if ch != '$' {
            offset += ch.len_utf8();
            continue;
        }
        match chars.next() {
            Some('$') => offset += 2,
            Some(digit) if digit.is_ascii_digit() => {
                let group = digit as usize - '0' as usize;
                if group > group_count {
                    return Err(TextError::malformed_pattern(format!(
                        "replacement references ${group} but the pattern declares {group_count} \
                         capture group(s)"
                    ))
                    .at_offset(offset));
                }
                offset += 2;
            }
            Some(other) => {
                return Err(TextError::malformed_pattern(format!(
                    "replacement contains `${other}`; write `$$` for a literal dollar or \
                     `$0`..`$9` for a capture group"
                ))
                .at_offset(offset))
            }
            None => {
                return Err(TextError::malformed_pattern(
                    "replacement ends with a bare `$`; write `$$` for a literal dollar",
                )
                .at_offset(offset))
            }
        }
    }
    Ok(())
}

/// Expands a template that [`check_template`] already accepted.
///
/// Infallible by construction: every reference was proved in range before the
/// document was scanned, so the only thing left to decide here is what a group
/// that exists but did not participate in *this* match expands to. That is the
/// empty string — `(a)|(b)` matching `b` genuinely captured nothing in group 1,
/// which is a fact about the match, not a defect in the request.
fn expand_template(template: &str, found: &Match, subject: &str) -> String {
    let mut out = String::with_capacity(template.len());
    let mut chars = template.chars();
    while let Some(ch) = chars.next() {
        if ch != '$' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('$') => out.push('$'),
            Some(digit) if digit.is_ascii_digit() => {
                let group = digit as usize - '0' as usize;
                if let Some(text) =
                    found.groups.get(group).copied().flatten().and_then(|span| span.slice(subject))
                {
                    out.push_str(text);
                }
            }
            // Unreachable after validation; emitting the bytes verbatim keeps
            // this from being a silent truncation if that ever stops holding.
            Some(other) => {
                out.push('$');
                out.push(other);
            }
            None => out.push('$'),
        }
    }
    out
}

/// Whether `offset` sits at the start of a line.
///
/// A lone `\r` counts as a terminator, matching the literal matcher's
/// whole-line rule, so a file with old-Mac endings does not silently lose
/// indentation handling.
fn begins_line(subject: &str, offset: usize) -> bool {
    if offset == 0 {
        return true;
    }
    let bytes = subject.as_bytes();
    match bytes.get(offset - 1) {
        Some(b'\n') => true,
        Some(b'\r') => bytes.get(offset) != Some(&b'\n'),
        _ => false,
    }
}

/// The whole-line window that a match falls inside.
///
/// The window always reaches at least to `span.end`, which matters when a match
/// swallows the terminator of the last line it covers: clipping the window at
/// the line's content end would make the before/after splice address bytes
/// outside it.
fn affected_region(subject: &str, index: &LineIndex, span: ByteSpan) -> TextResult<Region> {
    if index.line_count() == 0 {
        return Ok(Region { line: 0, start: 0, end: subject.len() });
    }
    let first = index.line_at(span.start)?;
    let last = index.line_at(span.end)?;
    let start = index.line_start(first)?;
    let end = index.line_end(last)?.max(span.end);
    Ok(Region { line: first, start, end })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::MatchCase;

    fn limits() -> TextLimits {
        TextLimits::DEFAULT
    }

    fn lit(needle: &str, replacement: &str, occurrence: Occurrence) -> ReplaceRequest {
        ReplaceRequest {
            needle: Needle::Literal(needle.to_owned()),
            replacement: replacement.to_owned(),
            occurrence,
            ..ReplaceRequest::default()
        }
    }

    fn rex(pattern: &str, replacement: &str, occurrence: Occurrence) -> ReplaceRequest {
        ReplaceRequest {
            needle: Needle::Regex(pattern.to_owned()),
            replacement: replacement.to_owned(),
            occurrence,
            ..ReplaceRequest::default()
        }
    }

    fn run(subject: &str, request: &ReplaceRequest) -> ReplaceOutcome {
        replace(subject, request, &limits()).expect("replace should succeed")
    }

    fn text(subject: &str, request: &ReplaceRequest) -> String {
        run(subject, request).text
    }

    fn fail(subject: &str, request: &ReplaceRequest) -> TextError {
        replace(subject, request, &limits()).expect_err("replace should be refused")
    }

    fn capped(n: usize) -> SearchOptions {
        SearchOptions { max_matches: n, ..SearchOptions::default() }
    }

    // ------------------------------------------------------------ happy paths

    #[test]
    fn only_one_replaces_a_unique_needle() {
        let outcome = run("alpha beta gamma", &lit("beta", "BETA", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "alpha BETA gamma");
        assert_eq!(outcome.replaced, 1);
        assert!(!outcome.truncated);
        assert_eq!(outcome.edits, vec![ReplaceEdit::new(ByteSpan::new(6, 10), "BETA")]);
    }

    #[test]
    fn all_replaces_every_occurrence() {
        let outcome = run("one two one two one", &lit("one", "1", Occurrence::All));
        assert_eq!(outcome.text, "1 two 1 two 1");
        assert_eq!(outcome.replaced, 3);
    }

    #[test]
    fn first_and_last_pick_opposite_ends() {
        let subject = "tag mid tag end tag";
        assert_eq!(text(subject, &lit("tag", "X", Occurrence::First)), "X mid tag end tag");
        assert_eq!(text(subject, &lit("tag", "X", Occurrence::Last)), "tag mid tag end X");
    }

    #[test]
    fn nth_is_one_based() {
        let subject = "aaa|aaa|aaa";
        assert_eq!(text(subject, &lit("aaa", "Z", Occurrence::Nth(1))), "Z|aaa|aaa");
        assert_eq!(text(subject, &lit("aaa", "Z", Occurrence::Nth(2))), "aaa|Z|aaa");
        assert_eq!(text(subject, &lit("aaa", "Z", Occurrence::Nth(3))), "aaa|aaa|Z");
    }

    #[test]
    fn zero_length_replacement_deletes() {
        let outcome = run("foo\nbar\nbaz\n", &lit("bar\n", "", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "foo\nbaz\n");
        assert_eq!(outcome.edits[0].replacement, "");
    }

    #[test]
    fn replacement_containing_the_needle_is_not_rematched() {
        let outcome = run("foo foo foo", &lit("foo", "foofoo", Occurrence::All));
        assert_eq!(outcome.text, "foofoo foofoo foofoo");
        assert_eq!(outcome.replaced, 3);
    }

    #[test]
    fn a_needle_spanning_the_whole_subject_is_replaced() {
        assert_eq!(text("exact", &lit("exact", "other", Occurrence::OnlyOne)), "other");
    }

    #[test]
    fn plan_replace_matches_what_replace_applies() {
        let request = lit("one", "1", Occurrence::All);
        let plan = plan_replace("one one", &request, &limits()).expect("plan");
        assert_eq!(plan, run("one one", &request).edits);
    }

    // --------------------------------------------------------- empty subjects

    #[test]
    fn empty_subject_yields_no_match() {
        assert_eq!(fail("", &lit("abc", "x", Occurrence::OnlyOne)).code, TextErrorCode::NoMatch);
        assert_eq!(fail("", &lit("abc", "x", Occurrence::All)).code, TextErrorCode::NoMatch);
        assert_eq!(fail("", &lit("abc", "x", Occurrence::Last)).code, TextErrorCode::NoMatch);
    }

    #[test]
    fn empty_subject_with_a_regex_that_matches_empty_still_edits() {
        let outcome = run("", &rex("x*", "-", Occurrence::All));
        assert_eq!(outcome.text, "-");
        assert_eq!(outcome.replaced, 1);
    }

    #[test]
    fn preview_of_an_empty_subject_reports_line_one() {
        let views = preview("", &rex("x*", "-", Occurrence::All), &limits()).expect("preview");
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].line, 1);
        assert_eq!(views[0].before, "");
        assert_eq!(views[0].after, "-");
    }

    // ------------------------------------------------------- needle too short

    #[test]
    fn a_two_character_literal_is_refused_by_default() {
        let error = fail("if (x) if (y)", &lit("if", "when", Occurrence::First));
        assert_eq!(error.code, TextErrorCode::NeedleTooShort);
        assert!(error.detail.contains("2 character"), "{}", error.detail);
    }

    #[test]
    fn an_empty_literal_is_refused_even_with_no_minimum() {
        let request = ReplaceRequest {
            needle: Needle::Literal(String::new()),
            min_literal_len: 0,
            ..ReplaceRequest::default()
        };
        let error = fail("anything", &request);
        assert_eq!(error.code, TextErrorCode::NeedleTooShort);
    }

    #[test]
    fn the_minimum_counts_characters_not_bytes() {
        // "é" is one character and two bytes; a byte-counting rule would let it
        // through a minimum of two.
        let request = ReplaceRequest { min_literal_len: 2, ..lit("é", "e", Occurrence::First) };
        assert_eq!(fail("café", &request).code, TextErrorCode::NeedleTooShort);

        let relaxed = ReplaceRequest { min_literal_len: 1, ..lit("é", "e", Occurrence::First) };
        assert_eq!(text("café", &relaxed), "cafe");
    }

    #[test]
    fn an_empty_regex_pattern_is_refused() {
        let error = fail("anything", &rex("", "x", Occurrence::First));
        assert_eq!(error.code, TextErrorCode::NeedleTooShort);
    }

    #[test]
    fn the_minimum_does_not_apply_to_regexes() {
        // Two characters, but they mean something precise.
        assert_eq!(text("a1b2", &rex("\\d", "#", Occurrence::All)), "a#b#");
    }

    // ------------------------------------------------------------- ambiguity

    #[test]
    fn only_one_refuses_multiple_matches_and_names_three_lines() {
        let subject = "target\nfiller\ntarget\nfiller\ntarget\nfiller\ntarget\n";
        let error = fail(subject, &lit("target", "x", Occurrence::OnlyOne));
        assert_eq!(error.code, TextErrorCode::AmbiguousMatch);
        assert!(error.detail.contains("found 4 occurrences"), "{}", error.detail);
        assert!(error.detail.contains("1, 3, 5"), "{}", error.detail);
        assert!(!error.detail.contains("7"), "only the first three are quoted: {}", error.detail);
        assert_eq!(error.offset, Some(0));
    }

    #[test]
    fn only_one_with_exactly_two_matches_is_still_ambiguous() {
        let error = fail("dup dup", &lit("dup", "x", Occurrence::OnlyOne));
        assert_eq!(error.code, TextErrorCode::AmbiguousMatch);
        assert!(error.detail.contains("found 2 occurrences"), "{}", error.detail);
    }

    #[test]
    fn only_one_with_no_match_is_no_match() {
        let error = fail("nothing here", &lit("absent", "x", Occurrence::OnlyOne));
        assert_eq!(error.code, TextErrorCode::NoMatch);
    }

    #[test]
    fn nth_zero_is_out_of_range() {
        let error = fail("aaa aaa", &lit("aaa", "x", Occurrence::Nth(0)));
        assert_eq!(error.code, TextErrorCode::OutOfRange);
        assert!(error.detail.contains("1-based"), "{}", error.detail);
    }

    #[test]
    fn nth_past_the_match_count_is_no_match() {
        let error = fail("aaa aaa", &lit("aaa", "x", Occurrence::Nth(3)));
        assert_eq!(error.code, TextErrorCode::NoMatch);
        assert!(error.detail.contains("occurs 2"), "{}", error.detail);
    }

    // ------------------------------------------------------------ truncation

    #[test]
    fn all_refuses_a_truncated_scan() {
        let request = ReplaceRequest { search: capped(2), ..lit("hit", "x", Occurrence::All) };
        let error = fail("hit hit hit hit hit", &request);
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("leave the rest behind"), "{}", error.detail);
    }

    #[test]
    fn last_refuses_a_truncated_scan() {
        let request = ReplaceRequest { search: capped(2), ..lit("hit", "x", Occurrence::Last) };
        let error = fail("hit hit hit hit hit", &request);
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("rightmost"), "{}", error.detail);
    }

    #[test]
    fn first_survives_a_truncated_scan_and_says_so() {
        let request = ReplaceRequest { search: capped(2), ..lit("hit", "x", Occurrence::First) };
        let outcome = run("hit hit hit hit hit", &request);
        assert_eq!(outcome.text, "x hit hit hit hit");
        assert!(outcome.truncated);
    }

    #[test]
    fn nth_inside_the_cap_survives_truncation() {
        let request = ReplaceRequest { search: capped(2), ..lit("hit", "x", Occurrence::Nth(2)) };
        let outcome = run("hit hit hit hit", &request);
        assert_eq!(outcome.text, "hit x hit hit");
        assert!(outcome.truncated);
    }

    #[test]
    fn nth_beyond_the_cap_refuses_rather_than_reporting_no_match() {
        let request = ReplaceRequest { search: capped(2), ..lit("hit", "x", Occurrence::Nth(3)) };
        let error = fail("hit hit hit hit", &request);
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn only_one_cannot_prove_uniqueness_under_a_cap_of_one() {
        let request = ReplaceRequest { search: capped(1), ..lit("hit", "x", Occurrence::OnlyOne) };
        let error = fail("hit hit hit", &request);
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("uniqueness"), "{}", error.detail);
    }

    #[test]
    fn only_one_reports_ambiguity_when_the_cap_already_proved_it() {
        let request = ReplaceRequest { search: capped(2), ..lit("hit", "x", Occurrence::OnlyOne) };
        let error = fail("hit hit hit hit", &request);
        assert_eq!(error.code, TextErrorCode::AmbiguousMatch);
        assert!(error.detail.contains("at least 2"), "{}", error.detail);
    }

    #[test]
    fn a_cap_of_zero_hides_even_the_first_match() {
        let request = ReplaceRequest { search: capped(0), ..lit("hit", "x", Occurrence::First) };
        let error = fail("hit hit", &request);
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("stopped looking"), "{}", error.detail);
    }

    #[test]
    fn a_regex_scan_honours_the_callers_cap_too() {
        let request = ReplaceRequest { search: capped(2), ..rex("hit", "x", Occurrence::All) };
        let error = fail("hit hit hit hit", &request);
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    // ---------------------------------------------------------------- Unicode

    #[test]
    fn multibyte_needles_and_replacements_round_trip() {
        let outcome = run("café ☕ naïve", &lit("café", "tea", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "tea ☕ naïve");
        assert_eq!(outcome.edits[0].span, ByteSpan::new(0, 5));
    }

    #[test]
    fn a_combining_mark_is_part_of_the_needle() {
        // "cafe" + U+0301 COMBINING ACUTE: five characters, six bytes.
        let subject = "cafe\u{301} time";
        let outcome = run(subject, &lit("cafe\u{301}", "tea", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "tea time");

        // The precomposed form is a different needle and must not match.
        assert_eq!(
            fail(subject, &lit("café", "tea", Occurrence::OnlyOne)).code,
            TextErrorCode::NoMatch
        );
    }

    #[test]
    fn emoji_sequences_replace_as_a_unit() {
        let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
        let subject = format!("a {family} b");
        let outcome = run(&subject, &lit(family, "[family]", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "a [family] b");
    }

    #[test]
    fn a_replacement_may_be_wider_than_what_it_replaces() {
        let outcome = run("abc", &lit("abc", "日本語のテキスト", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "日本語のテキスト");
    }

    #[test]
    fn spans_reported_for_unicode_matches_are_byte_offsets() {
        let outcome = run("αβγ delta αβγ", &lit("delta", "d", Occurrence::OnlyOne));
        assert_eq!(outcome.edits[0].span, ByteSpan::new(7, 12));
        assert_eq!(outcome.text, "αβγ d αβγ");
    }

    // ------------------------------------------------------------------- CRLF

    #[test]
    fn crlf_terminators_survive_a_replace() {
        let outcome = run("one\r\ntwo\r\nthree\r\n", &lit("two", "2", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "one\r\n2\r\nthree\r\n");
    }

    #[test]
    fn whole_line_matching_works_against_crlf() {
        let request = ReplaceRequest {
            search: SearchOptions { whole_line: true, ..SearchOptions::default() },
            ..lit("two", "second", Occurrence::OnlyOne)
        };
        assert_eq!(text("one\r\ntwo\r\nthree\r\n", &request), "one\r\nsecond\r\nthree\r\n");
    }

    #[test]
    fn whole_line_refuses_a_substring_of_a_longer_line() {
        let request = ReplaceRequest {
            search: SearchOptions { whole_line: true, ..SearchOptions::default() },
            ..lit("two", "second", Occurrence::OnlyOne)
        };
        assert_eq!(fail("one\r\ntwoish\r\n", &request).code, TextErrorCode::NoMatch);
    }

    #[test]
    fn deleting_a_crlf_line_takes_its_terminator() {
        let outcome = run("a\r\nb\r\nc\r\n", &lit("b\r\n", "", Occurrence::OnlyOne));
        assert_eq!(outcome.text, "a\r\nc\r\n");
    }

    // --------------------------------------------------------- search options

    #[test]
    fn ascii_case_insensitive_search_reports_the_real_bytes() {
        let request = ReplaceRequest {
            search: SearchOptions { case: MatchCase::AsciiInsensitive, ..SearchOptions::default() },
            ..lit("hello", "hi", Occurrence::All)
        };
        assert_eq!(text("Hello HELLO hello", &request), "hi hi hi");
    }

    #[test]
    fn whitespace_run_tolerance_anchors_a_reformatted_needle() {
        let request = ReplaceRequest {
            search: SearchOptions { ignore_whitespace_runs: true, ..SearchOptions::default() },
            ..lit("let x = 1;", "let x = 2;", Occurrence::OnlyOne)
        };
        assert_eq!(text("  let   x  =  1;\n", &request), "  let x = 2;\n");
    }

    // ------------------------------------------------------------------ regex

    #[test]
    fn regex_groups_expand_in_the_replacement() {
        let outcome =
            run("ada@example bob@example", &rex("([a-z]+)@([a-z]+)", "$2/$1", Occurrence::All));
        assert_eq!(outcome.text, "example/ada example/bob");
    }

    #[test]
    fn dollar_zero_is_the_whole_match() {
        assert_eq!(text("abc", &rex("b", "[$0]", Occurrence::OnlyOne)), "a[b]c");
    }

    #[test]
    fn double_dollar_is_a_literal_dollar() {
        assert_eq!(text("price", &rex("price", "$$9", Occurrence::OnlyOne)), "$9");
    }

    #[test]
    fn dollar_nine_is_a_group_reference_when_the_pattern_has_nine() {
        let pattern = "(a)(b)(c)(d)(e)(f)(g)(h)(i)";
        assert_eq!(text("abcdefghi", &rex(pattern, "$9$1", Occurrence::OnlyOne)), "ia");
    }

    #[test]
    fn a_reference_to_a_group_the_pattern_lacks_is_malformed() {
        let error = fail("ada@example", &rex("([a-z]+)@([a-z]+)", "$3", Occurrence::First));
        assert_eq!(error.code, TextErrorCode::MalformedPattern);
        assert!(error.detail.contains("$3"), "{}", error.detail);
        assert!(error.detail.contains("2 capture group"), "{}", error.detail);
    }

    #[test]
    fn a_bad_template_is_refused_even_when_nothing_matches() {
        // Validation happens before the scan, so a caller bug is reported as a
        // caller bug rather than masked by a NoMatch.
        let error = fail("nothing", &rex("(zzz)", "$5", Occurrence::First));
        assert_eq!(error.code, TextErrorCode::MalformedPattern);
    }

    #[test]
    fn a_bare_dollar_in_a_regex_template_is_malformed() {
        let error = fail("abc", &rex("abc", "cost: $x", Occurrence::First));
        assert_eq!(error.code, TextErrorCode::MalformedPattern);
        assert!(error.detail.contains("$$"), "{}", error.detail);
    }

    #[test]
    fn a_trailing_dollar_in_a_regex_template_is_malformed() {
        let error = fail("abc", &rex("abc", "cost$", Occurrence::First));
        assert_eq!(error.code, TextErrorCode::MalformedPattern);
        assert!(error.detail.contains("bare"), "{}", error.detail);
    }

    #[test]
    fn a_dollar_in_a_literal_replacement_is_verbatim() {
        // No template expansion for literals: the caller's text is the text.
        assert_eq!(text("cost", &lit("cost", "$1 and $$", Occurrence::OnlyOne)), "$1 and $$");
    }

    #[test]
    fn a_group_that_did_not_participate_expands_empty() {
        assert_eq!(text("b", &rex("(a)|(b)", "[$1][$2]", Occurrence::OnlyOne)), "[][b]");
    }

    #[test]
    fn an_unparsable_pattern_is_malformed() {
        let error = fail("abc", &rex("(unclosed", "x", Occurrence::First));
        assert_eq!(error.code, TextErrorCode::MalformedPattern);
    }

    #[test]
    fn zero_length_regex_matches_become_insertions() {
        let outcome = run("abc", &rex("x*", "-", Occurrence::All));
        assert_eq!(outcome.text, "-a-b-c-");
        assert_eq!(outcome.replaced, 4);
        assert!(outcome.edits.iter().all(|edit| edit.span.is_empty()));
    }

    #[test]
    fn regex_case_insensitivity_comes_from_regex_options() {
        let request = ReplaceRequest {
            regex: RegexOptions { case_insensitive: true, ..RegexOptions::default() },
            ..rex("hello", "hi", Occurrence::All)
        };
        assert_eq!(text("Hello HELLO", &request), "hi hi");
    }

    #[test]
    fn adversarial_nested_quantifier_terminates_without_matching() {
        // The classic catastrophic-backtracking shape. A backtracking engine
        // would still be running; this one is a linear NFA simulation and must
        // answer "no match" inside the step budget.
        let subject = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!";
        let error = fail(subject, &rex("(a+)+b", "x", Occurrence::OnlyOne));
        assert_eq!(error.code, TextErrorCode::NoMatch);
    }

    // ---------------------------------------------------------- preserve indent

    #[test]
    fn preserve_indent_shifts_a_block_into_place() {
        let subject = "class A {\n    old();\n}\n";
        let request = ReplaceRequest {
            preserve_indent: true,
            ..lit("    old();", "fresh();\nmore();", Occurrence::OnlyOne)
        };
        assert_eq!(text(subject, &request), "class A {\n    fresh();\n    more();\n}\n");
    }

    #[test]
    fn preserve_indent_keeps_relative_nesting() {
        let subject = "fn outer() {\n    call();\n}\n";
        let request = ReplaceRequest {
            preserve_indent: true,
            ..lit("    call();", "if x {\n  call();\n}", Occurrence::OnlyOne)
        };
        assert_eq!(text(subject, &request), "fn outer() {\n    if x {\n      call();\n    }\n}\n");
    }

    #[test]
    fn preserve_indent_does_nothing_for_a_mid_line_match() {
        let subject = "class A {\n    old();\n}\n";
        let request = ReplaceRequest {
            preserve_indent: true,
            ..lit("old();", "a();\nb();", Occurrence::OnlyOne)
        };
        assert_eq!(text(subject, &request), "class A {\n    a();\nb();\n}\n");
    }

    #[test]
    fn preserve_indent_is_off_unless_asked_for() {
        let subject = "class A {\n    old();\n}\n";
        let request = lit("    old();", "fresh();\nmore();", Occurrence::OnlyOne);
        assert_eq!(text(subject, &request), "class A {\nfresh();\nmore();\n}\n");
    }

    #[test]
    fn preserve_indent_leaves_a_column_zero_match_alone() {
        let subject = "top();\n";
        let request = ReplaceRequest {
            preserve_indent: true,
            ..lit("top();", "a();\n    b();", Occurrence::OnlyOne)
        };
        assert_eq!(text(subject, &request), "a();\n    b();\n");
    }

    #[test]
    fn preserve_indent_applies_to_regex_replacements_too() {
        let subject = "obj {\n\tvalue = 1;\n}\n";
        let request = ReplaceRequest {
            preserve_indent: true,
            ..rex("\tvalue = (\\d);", "value = $1;\nchecked = true;", Occurrence::OnlyOne)
        };
        assert_eq!(text(subject, &request), "obj {\n\tvalue = 1;\n\tchecked = true;\n}\n");
    }

    // -------------------------------------------------------------- apply_edits

    #[test]
    fn apply_edits_on_an_empty_batch_is_the_identity() {
        assert_eq!(apply_edits("unchanged", &[], &limits()).expect("apply"), "unchanged");
    }

    #[test]
    fn apply_edits_sorts_an_out_of_order_batch() {
        let edits = vec![
            ReplaceEdit::new(ByteSpan::new(6, 9), "THREE"),
            ReplaceEdit::new(ByteSpan::new(0, 3), "ONE"),
        ];
        assert_eq!(apply_edits("one_x_two", &edits, &limits()).expect("apply"), "ONE_x_THREE");
    }

    #[test]
    fn apply_edits_refuses_overlapping_spans_and_names_both() {
        let edits = vec![
            ReplaceEdit::new(ByteSpan::new(0, 5), "a"),
            ReplaceEdit::new(ByteSpan::new(3, 8), "b"),
        ];
        let error = apply_edits("0123456789", &edits, &limits()).expect_err("overlap");
        assert_eq!(error.code, TextErrorCode::OverlappingEdits);
        assert!(error.detail.contains("[0, 5)"), "{}", error.detail);
        assert!(error.detail.contains("[3, 8)"), "{}", error.detail);
    }

    #[test]
    fn apply_edits_catches_an_overlap_nested_inside_a_longer_span() {
        // Adjacent-pair comparison would miss this: sorted, the nested edit sits
        // between two spans that do not touch each other.
        let edits = vec![
            ReplaceEdit::new(ByteSpan::new(0, 9), "wide"),
            ReplaceEdit::new(ByteSpan::new(4, 5), "inner"),
        ];
        let error = apply_edits("0123456789", &edits, &limits()).expect_err("overlap");
        assert_eq!(error.code, TextErrorCode::OverlappingEdits);
    }

    #[test]
    fn apply_edits_allows_two_insertions_at_one_point() {
        let edits = vec![
            ReplaceEdit::new(ByteSpan::empty_at(2), "<"),
            ReplaceEdit::new(ByteSpan::empty_at(2), ">"),
        ];
        assert_eq!(apply_edits("abcd", &edits, &limits()).expect("apply"), "ab<>cd");
    }

    #[test]
    fn apply_edits_allows_an_insertion_abutting_a_replacement() {
        let edits = vec![
            ReplaceEdit::new(ByteSpan::new(0, 2), "AB"),
            ReplaceEdit::new(ByteSpan::empty_at(2), "|"),
        ];
        assert_eq!(apply_edits("abcd", &edits, &limits()).expect("apply"), "AB|cd");
    }

    #[test]
    fn apply_edits_refuses_a_span_inside_a_character() {
        // "é" occupies bytes 1..3 of "héllo".
        let edits = vec![ReplaceEdit::new(ByteSpan::new(0, 2), "x")];
        let error = apply_edits("héllo", &edits, &limits()).expect_err("boundary");
        assert_eq!(error.code, TextErrorCode::NotCharBoundary);
        assert_eq!(error.offset, Some(2));

        let edits = vec![ReplaceEdit::new(ByteSpan::new(2, 4), "x")];
        let error = apply_edits("héllo", &edits, &limits()).expect_err("boundary");
        assert_eq!(error.code, TextErrorCode::NotCharBoundary);
        assert_eq!(error.offset, Some(2));
    }

    #[test]
    fn apply_edits_refuses_a_reversed_span() {
        let edits = vec![ReplaceEdit::new(ByteSpan::new(5, 3), "x")];
        let error = apply_edits("0123456789", &edits, &limits()).expect_err("reversed");
        assert_eq!(error.code, TextErrorCode::OutOfRange);
        assert!(error.detail.contains("reversed"), "{}", error.detail);
    }

    #[test]
    fn apply_edits_refuses_a_span_past_the_end() {
        let edits = vec![ReplaceEdit::new(ByteSpan::new(2, 99), "x")];
        let error = apply_edits("0123456789", &edits, &limits()).expect_err("past end");
        assert_eq!(error.code, TextErrorCode::OutOfRange);
        assert_eq!(error.offset, Some(99));
    }

    #[test]
    fn apply_edits_refuses_more_edits_than_the_match_limit() {
        let tiny = TextLimits::TINY;
        let edits: Vec<ReplaceEdit> = (0..tiny.max_matches + 1)
            .map(|i| ReplaceEdit::new(ByteSpan::empty_at(i), "."))
            .collect();
        let subject = "x".repeat(64);
        let error = apply_edits(&subject, &edits, &tiny).expect_err("too many");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("edit batch"), "{}", error.detail);
    }

    #[test]
    fn apply_edits_refuses_an_output_that_outgrows_the_limit() {
        let tiny = TextLimits::TINY;
        let edits =
            vec![ReplaceEdit::new(ByteSpan::new(0, 1), "z".repeat(tiny.max_document_bytes + 1))];
        let error = apply_edits("abc", &edits, &tiny).expect_err("too big");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("would produce"), "{}", error.detail);
    }

    #[test]
    fn apply_edits_refuses_a_subject_over_the_document_limit() {
        let tiny = TextLimits::TINY;
        let subject = "x".repeat(tiny.max_document_bytes + 1);
        let error = apply_edits(&subject, &[], &tiny).expect_err("too big");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn apply_edits_handles_a_hundred_disjoint_edits_in_order() {
        let subject = "ab".repeat(100);
        let edits: Vec<ReplaceEdit> = (0..100)
            .rev()
            .map(|i| ReplaceEdit::new(ByteSpan::new(i * 2, i * 2 + 1), "X"))
            .collect();
        let applied = apply_edits(&subject, &edits, &limits()).expect("apply");
        assert_eq!(applied, "Xb".repeat(100));
    }

    // ------------------------------------------------------------------ limits

    #[test]
    fn a_subject_over_the_document_limit_is_refused_before_scanning() {
        let tiny = TextLimits::TINY;
        let subject = "needle".to_owned() + &"x".repeat(tiny.max_document_bytes);
        let request = lit("needle", "n", Occurrence::OnlyOne);
        let error = replace(&subject, &request, &tiny).expect_err("too big");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn a_replacement_over_the_document_limit_is_refused() {
        let tiny = TextLimits::TINY;
        let request = ReplaceRequest {
            needle: Needle::Literal("abc".to_owned()),
            replacement: "y".repeat(tiny.max_document_bytes + 1),
            ..ReplaceRequest::default()
        };
        let error = replace("abc", &request, &tiny).expect_err("too big");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("replacement is"), "{}", error.detail);
    }

    #[test]
    fn an_oversized_pattern_is_refused() {
        let tiny = TextLimits::TINY;
        let pattern = "a".repeat(tiny.max_pattern_bytes + 1);
        let request = rex(&pattern, "x", Occurrence::First);
        let error = replace("aaa", &request, &tiny).expect_err("pattern too big");
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    // ----------------------------------------------------------------- preview

    #[test]
    fn preview_shows_whole_lines_and_a_one_based_line_number() {
        let subject = "alpha\nbeta gamma\ndelta\n";
        let views = preview(subject, &lit("gamma", "GAMMA", Occurrence::OnlyOne), &limits())
            .expect("preview");
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].line, 2);
        assert_eq!(views[0].before, "beta gamma");
        assert_eq!(views[0].after, "beta GAMMA");
        assert_eq!(views[0].span, ByteSpan::new(11, 16));
    }

    #[test]
    fn preview_covers_every_line_a_multi_line_match_touches() {
        let subject = "one\ntwo\nthree\nfour\n";
        let views = preview(subject, &lit("two\nthree", "TT", Occurrence::OnlyOne), &limits())
            .expect("preview");
        assert_eq!(views[0].line, 2);
        assert_eq!(views[0].before, "two\nthree");
        assert_eq!(views[0].after, "TT");
    }

    #[test]
    fn preview_of_a_match_that_swallows_a_terminator_reaches_the_next_line() {
        let subject = "one\ntwo\n";
        let views = preview(subject, &lit("one\n", "1\n", Occurrence::OnlyOne), &limits())
            .expect("preview");
        assert_eq!(views[0].line, 1);
        assert_eq!(views[0].before, "one\ntwo");
        assert_eq!(views[0].after, "1\ntwo");
    }

    #[test]
    fn preview_lists_one_entry_per_planned_edit() {
        let subject = "x\nhit\nhit\n";
        let views =
            preview(subject, &lit("hit", "H", Occurrence::All), &limits()).expect("preview");
        assert_eq!(views.len(), 2);
        assert_eq!(views[0].line, 2);
        assert_eq!(views[1].line, 3);
    }

    #[test]
    fn preview_reflects_template_expansion_and_indentation() {
        let subject = "cfg {\n    key = 1;\n}\n";
        let request = ReplaceRequest {
            preserve_indent: true,
            ..rex("    key = (\\d);", "key = $1;\nlocked = true;", Occurrence::OnlyOne)
        };
        let views = preview(subject, &request, &limits()).expect("preview");
        assert_eq!(views[0].after, "    key = 1;\n    locked = true;");
    }

    #[test]
    fn preview_refuses_exactly_where_replace_refuses() {
        let subject = "dup dup";
        let request = lit("dup", "x", Occurrence::OnlyOne);
        let error = preview(subject, &request, &limits()).expect_err("ambiguous");
        assert_eq!(error.code, TextErrorCode::AmbiguousMatch);
    }

    #[test]
    fn preview_edits_keeps_astral_byte_spans_and_crlf_lines_exact() {
        let subject = "\u{1f680}one\r\ntwo\r\n";
        let edits = [ReplaceEdit::new(ByteSpan::new(4, 7), "ONE")];
        let previews = preview_edits(subject, &edits, &limits()).expect("preview");
        assert_eq!(previews.len(), 1);
        assert_eq!(previews[0].line, 1);
        assert_eq!(previews[0].before, "\u{1f680}one\r");
        assert_eq!(previews[0].after, "\u{1f680}ONE\r");
        assert_eq!(previews[0].span, ByteSpan::new(4, 7));
    }

    // ------------------------------------------------------------------- serde

    #[test]
    fn occurrence_wire_shape_is_adjacently_tagged() {
        assert_eq!(serde_json::to_string(&Occurrence::First).expect("json"), r#"{"kind":"first"}"#);
        assert_eq!(
            serde_json::to_string(&Occurrence::OnlyOne).expect("json"),
            r#"{"kind":"onlyOne"}"#
        );
        assert_eq!(
            serde_json::to_string(&Occurrence::Nth(3)).expect("json"),
            r#"{"kind":"nth","value":3}"#
        );
        let parsed: Occurrence =
            serde_json::from_str(r#"{"kind":"nth","value":7}"#).expect("parse");
        assert_eq!(parsed, Occurrence::Nth(7));
    }

    #[test]
    fn needle_wire_shape_carries_its_payload() {
        assert_eq!(
            serde_json::to_string(&Needle::Regex("a.b".to_owned())).expect("json"),
            r#"{"kind":"regex","value":"a.b"}"#
        );
        let parsed: Needle =
            serde_json::from_str(r#"{"kind":"literal","value":"abc"}"#).expect("parse");
        assert_eq!(parsed, Needle::Literal("abc".to_owned()));
    }

    #[test]
    fn a_minimal_request_deserialises_to_the_strict_defaults() {
        let request: ReplaceRequest = serde_json::from_str(
            r#"{"needle":{"kind":"literal","value":"abc"},"replacement":"z"}"#,
        )
        .expect("parse");
        assert_eq!(request.occurrence, Occurrence::OnlyOne);
        assert_eq!(request.min_literal_len, DEFAULT_MIN_LITERAL_LEN);
        assert!(!request.preserve_indent);
        assert_eq!(request.search, SearchOptions::default());
    }

    #[test]
    fn request_fields_are_camel_case_on_the_wire() {
        let json = serde_json::to_string(&lit("abc", "z", Occurrence::All)).expect("json");
        assert!(json.contains("\"minLiteralLen\":3"), "{json}");
        assert!(json.contains("\"preserveIndent\":false"), "{json}");
    }

    #[test]
    fn outcome_and_preview_serialise_in_camel_case() {
        let outcome = run("abc", &lit("abc", "z", Occurrence::OnlyOne));
        let json = serde_json::to_string(&outcome).expect("json");
        assert!(json.contains("\"replaced\":1"), "{json}");
        assert!(json.contains("\"truncated\":false"), "{json}");

        let views = preview("abc", &lit("abc", "z", Occurrence::OnlyOne), &limits()).expect("view");
        let json = serde_json::to_string(&views[0]).expect("json");
        assert!(json.contains("\"before\":\"abc\""), "{json}");
        assert!(json.contains("\"after\":\"z\""), "{json}");
    }

    #[test]
    fn an_edit_round_trips_through_json() {
        let edit = ReplaceEdit::new(ByteSpan::new(3, 7), "x");
        let json = serde_json::to_string(&edit).expect("json");
        let back: ReplaceEdit = serde_json::from_str(&json).expect("parse");
        assert_eq!(edit, back);
    }

    // ------------------------------------------------------------- adversarial

    #[test]
    fn a_needle_that_is_only_whitespace_still_obeys_the_minimum() {
        // Three spaces clears the character minimum, and the engine must still
        // treat it as an ordinary needle rather than a formatting hint.
        let outcome = run("a   b   c", &lit("   ", "_", Occurrence::All));
        assert_eq!(outcome.text, "a_b_c");
    }

    #[test]
    fn a_lone_carriage_return_does_not_confuse_line_reporting() {
        let subject = "one\rtwo\rthree";
        let error = fail(subject, &lit("zzz", "x", Occurrence::OnlyOne));
        assert_eq!(error.code, TextErrorCode::NoMatch);
        // A lone `\r` is not a line terminator for the index, so the whole
        // document is line 1 and a match at its start begins a line.
        assert!(begins_line(subject, 0));
        assert!(begins_line(subject, 4));
    }

    #[test]
    fn overlapping_needle_occurrences_are_resolved_without_double_editing() {
        // "aaa" in "aaaaa" overlaps itself; the planner must emit disjoint
        // edits or apply_edits would refuse its own plan.
        let outcome = run("aaaaa", &lit("aaa", "b", Occurrence::All));
        assert_eq!(outcome.text, "baa");
        assert_eq!(outcome.replaced, 1);
    }

    #[test]
    fn a_plan_is_always_applicable_to_the_document_it_was_built_from() {
        let subject = "α x α x α\nβ y β\n";
        for occurrence in [Occurrence::First, Occurrence::Last, Occurrence::All, Occurrence::Nth(2)]
        {
            let request = lit("α", "gamma", Occurrence::OnlyOne);
            let request = ReplaceRequest { occurrence, min_literal_len: 1, ..request };
            let plan = plan_replace(subject, &request, &limits()).expect("plan");
            apply_edits(subject, &plan, &limits()).expect("a fresh plan must apply");
        }
    }

    #[test]
    fn a_replacement_full_of_dollars_is_safe_for_a_regex_when_escaped() {
        assert_eq!(text("total", &rex("total", "$$$$", Occurrence::OnlyOne)), "$$");
    }

    #[test]
    fn a_huge_number_of_matches_stays_inside_the_match_limit() {
        let tiny = TextLimits::TINY;
        let subject = "hit ".repeat(100);
        let request = lit("hit", "x", Occurrence::All);
        let error = replace(&subject, &request, &tiny).expect_err("capped");
        // 400 bytes fits the tiny document limit, so the refusal must come from
        // the match cap, not the size check.
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert!(error.detail.contains("leave the rest behind"), "{}", error.detail);
    }
}

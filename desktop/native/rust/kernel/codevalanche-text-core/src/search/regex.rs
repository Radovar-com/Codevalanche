//! A step-bounded regular-expression engine: Thompson construction to an NFA,
//! simulated with a parallel state set.
//!
//! ## Why not a backtracking matcher
//!
//! A workspace agent can be induced to search for an adversarial pattern. A
//! backtracking engine handed `(a+)+b` and thirty `a`s explores an exponential
//! number of paths before it concedes the match is impossible; that is a
//! denial-of-service primitive handed to whoever writes the prompt. This engine
//! compiles the pattern to an instruction program and advances every live
//! thread in lockstep through one pass of the subject, so total work is bounded
//! by `states * codepoints` regardless of what the pattern looks like. Every
//! step is additionally debited from an explicit budget, so even that bound is
//! not taken on trust: exhaustion is reported, never waited out.
//!
//! ## What is refused, and why refusing is the feature
//!
//! Lookaround, backreferences, atomic groups and possessive quantifiers cannot
//! be expressed as a Thompson NFA. Supporting them means reintroducing
//! backtracking, which means reintroducing the blowup. Each is rejected at
//! compile time with [`crate::TextErrorCode::MalformedPattern`] and a message
//! that names the construct, so the caller learns the pattern is unsupported
//! instead of receiving a silently different match.
//!
//! ## What a step costs, and why a big pattern can exhaust a small budget
//!
//! One step is one NFA state entered at one input position, plus one per thread
//! advanced across a codepoint. The simulation therefore spends on the order of
//! `states` steps per codepoint, while
//! [`TextLimits::regex_step_budget`](crate::TextLimits::regex_step_budget)
//! grants `maxRegexStepsPerByte` steps per byte. The consequence is worth
//! stating plainly rather than discovering in production: a pattern whose
//! compiled program is larger than that per-byte allowance will exhaust the
//! budget no matter how short the subject is. That is the limit working, not
//! failing — a 200-way alternation genuinely costs 200 state visits at every
//! position. Callers who need such a pattern raise `maxRegexStepsPerByte`
//! deliberately, which is a decision with a number attached, rather than
//! inheriting an unbounded matcher by default.
//!
//! ## ASCII class escapes, Unicode subjects
//!
//! `\d`, `\w`, `\s` and the `\b` boundary are ASCII-defined. Unicode property
//! tables ship with the toolchain and shift between releases; a golden recorded
//! against a Unicode-aware `\w` can start failing after a compiler upgrade,
//! which is precisely the drift the crate's determinism contract forbids.
//! Matching itself is over Unicode scalar values: `.` consumes exactly one
//! codepoint, classes compare codepoints, and every span reported lands on a
//! character boundary.


#[path = "regex_scan.rs"]
mod scanner;
use std::rc::Rc;

use serde::{Deserialize, Serialize};

use crate::error::{TextError, TextResult};
use crate::limits::TextLimits;
use crate::search::{Match, MatchTermination, Scan};
use crate::span::ByteSpan;

/// Largest `{n,m}` repetition count accepted.
///
/// Counted repetition is compiled by duplicating the sub-expression, so `n` is
/// a direct multiplier on program size. Without a cap, `a{4000000000}` is a
/// one-line out-of-memory.
const MAX_REPEAT: u32 = 1024;

/// Largest number of capture groups.
///
/// Every live thread carries a slot vector of `2 * (groups + 1)` entries and a
/// thread is spawned per alternative per input position. Capping groups caps
/// the per-thread payload at a size that stays cheap to clone.
const MAX_GROUPS: usize = 32;

/// Largest compiled program, in instructions.
///
/// The simulation cost is `states * codepoints`; a pattern that compiles to a
/// million states turns a linear-time engine into an unusable one even though
/// it never backtracks.
const MAX_PROGRAM: usize = 20_000;

// -------------------------------------------------------------------- options

/// Compile-time switches that change what a pattern means.
///
/// They are baked into the compiled [`Regex`] rather than supplied per search,
/// because a flag that can change between compile and match is a flag that will
/// eventually disagree with the program it was compiled against.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RegexOptions {
    /// Fold case when comparing literals and class members. Folding is simple
    /// (single scalar to single scalar); a character whose case mapping expands
    /// to several scalars, like `ß`, compares only to itself, because a
    /// one-codepoint instruction cannot consume two.
    pub case_insensitive: bool,
    /// Make `^` and `$` line-relative rather than subject-relative.
    pub multi_line: bool,
    /// Let `.` consume `\n`. Off by default so a line-oriented pattern cannot
    /// silently swallow the rest of the file.
    pub dot_matches_newline: bool,
    /// Require every match to begin exactly where the search begins. For
    /// [`Regex::find_all`] that means matches must tile the subject from offset
    /// zero without gaps; the first position that fails ends the scan.
    pub anchored: bool,
}

// ------------------------------------------------------------------ character
// ------------------------------------------------------------------- classes

/// A set of scalar-value ranges, optionally complemented.
///
/// Ranges are stored as written rather than normalised: a class is scanned at
/// most once per codepoint per thread step, and the step budget already bounds
/// how often that happens, so paying for a sort and merge at compile time buys
/// nothing a caller can observe.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ClassSet {
    negated: bool,
    ranges: Vec<(char, char)>,
}

const SURROGATE_LO: u32 = 0xD800;
const SURROGATE_HI: u32 = 0xDFFF;
const SCALAR_MAX: u32 = 0x10_FFFF;

/// Appends a scalar-value interval as `char` ranges, splitting around the
/// surrogate hole so no endpoint is an invalid `char`.
fn push_scalar_range(out: &mut Vec<(char, char)>, lo: u32, hi: u32) {
    if lo > hi {
        return;
    }
    let low_hi = hi.min(SURROGATE_LO - 1);
    if lo <= low_hi {
        if let (Some(a), Some(b)) = (char::from_u32(lo), char::from_u32(low_hi)) {
            out.push((a, b));
        }
    }
    let high_lo = lo.max(SURROGATE_HI + 1);
    let high_hi = hi.min(SCALAR_MAX);
    if high_lo <= high_hi {
        if let (Some(a), Some(b)) = (char::from_u32(high_lo), char::from_u32(high_hi)) {
            out.push((a, b));
        }
    }
}

/// The complement of a range list over the whole scalar space.
///
/// Needed because a negated shorthand inside a class (`[\D_]`) cannot be
/// expressed by flipping the class's own negation flag: the flag applies to the
/// union, and `[^\D]` would then mean the wrong thing.
fn complement(ranges: &[(char, char)]) -> Vec<(char, char)> {
    let mut sorted: Vec<(u32, u32)> = ranges.iter().map(|&(a, b)| (a as u32, b as u32)).collect();
    sorted.sort_unstable();
    let mut out = Vec::new();
    let mut next = 0u32;
    for (lo, hi) in sorted {
        if lo > next {
            push_scalar_range(&mut out, next, lo - 1);
        }
        next = next.max(hi.saturating_add(1));
    }
    if next <= SCALAR_MAX {
        push_scalar_range(&mut out, next, SCALAR_MAX);
    }
    out
}

fn digit_ranges() -> Vec<(char, char)> {
    vec![('0', '9')]
}

fn word_ranges() -> Vec<(char, char)> {
    vec![('0', '9'), ('A', 'Z'), ('_', '_'), ('a', 'z')]
}

fn space_ranges() -> Vec<(char, char)> {
    // U+0009..U+000D is tab, newline, vertical tab, form feed, carriage return.
    vec![('\t', '\r'), (' ', ' ')]
}

/// The range list and polarity behind `\d \D \w \W \s \S`, or `None` for a
/// character that is not one of those shorthands.
fn shorthand(c: char) -> Option<(Vec<(char, char)>, bool)> {
    match c {
        'd' => Some((digit_ranges(), false)),
        'D' => Some((digit_ranges(), true)),
        'w' => Some((word_ranges(), false)),
        'W' => Some((word_ranges(), true)),
        's' => Some((space_ranges(), false)),
        'S' => Some((space_ranges(), true)),
        _ => None,
    }
}

/// Lowercase `c` only when the mapping is one scalar to one scalar.
///
/// Multi-scalar mappings (`İ` lowercases to two codepoints) are left alone: an
/// instruction that consumes one codepoint cannot honour them, and silently
/// half-applying the mapping would make case-insensitive matching disagree with
/// itself depending on which side of the comparison the character sat on.
fn simple_lower(c: char) -> char {
    let mut it = c.to_lowercase();
    match (it.next(), it.next()) {
        (Some(one), None) => one,
        _ => c,
    }
}

/// Uppercase `c` only when the mapping is one scalar to one scalar.
fn simple_upper(c: char) -> char {
    let mut it = c.to_uppercase();
    match (it.next(), it.next()) {
        (Some(one), None) => one,
        _ => c,
    }
}

fn chars_equal_fold(a: char, b: char) -> bool {
    a == b || simple_lower(a) == simple_lower(b) || simple_upper(a) == simple_upper(b)
}

fn ranges_contain(ranges: &[(char, char)], c: char) -> bool {
    ranges.iter().any(|&(lo, hi)| (lo..=hi).contains(&c))
}

/// Tests membership, applying case folding before negation.
///
/// Folding after negation would make `[^a]` match `A` under
/// [`RegexOptions::case_insensitive`], which is the opposite of what the flag
/// promises.
fn class_matches(set: &ClassSet, c: char, fold: bool) -> bool {
    let mut hit = ranges_contain(&set.ranges, c);
    if !hit && fold {
        hit = ranges_contain(&set.ranges, simple_lower(c))
            || ranges_contain(&set.ranges, simple_upper(c));
    }
    hit != set.negated
}

/// ASCII word character, the definition shared by `\w` and `\b`.
fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

// ----------------------------------------------------------------------- ast

/// One node of the parsed pattern, addressed by index into [`Ast::nodes`].
///
/// The tree is an arena rather than a box graph so that neither construction,
/// traversal, nor `Drop` recurses. A pattern is attacker-controlled text and
/// `((((((...` is trivial to write; a recursive representation turns nesting
/// depth into stack depth and a crash is not a refusal.
#[derive(Debug, Clone)]
enum Node {
    Empty,
    Literal(char),
    AnyChar,
    Class(usize),
    LineStart,
    LineEnd,
    /// `true` for `\b`, `false` for `\B`.
    WordBoundary(bool),
    Group {
        /// 1-based capture index, or `None` for `(?: )`.
        slot: Option<usize>,
        child: usize,
    },
    Concat(Vec<usize>),
    Alternate(Vec<usize>),
    Repeat {
        child: usize,
        min: u32,
        /// `None` is open-ended (`*`, `+`, `{n,}`).
        max: Option<u32>,
        greedy: bool,
    },
}

#[derive(Debug)]
struct Ast {
    nodes: Vec<Node>,
    classes: Vec<ClassSet>,
    root: usize,
    group_count: usize,
}

/// A partially parsed group: the alternation branches already closed by `|`,
/// and the concatenation currently being accumulated.
struct Frame {
    slot: Option<usize>,
    alternatives: Vec<usize>,
    current: Vec<usize>,
    open_at: usize,
}

/// Held by [`Parser`] as an invariant: the frame stack is seeded with a root
/// frame in `new` and `close_group` refuses to pop it, so `last`/`last_mut`
/// never see an empty stack.
const FRAME_INVARIANT: &str = "parser keeps a root frame on the stack at all times";

fn refuse(construct: &str) -> TextError {
    TextError::malformed_pattern(format!(
        "{construct} is not supported: it cannot be simulated without backtracking, \
         and refusing it is what keeps this engine linear in the subject length"
    ))
}

struct Parser {
    /// Byte offset and value of each pattern character. Byte offsets are kept
    /// so a refusal can point at the construct in the caller's own string.
    units: Vec<(usize, char)>,
    end_offset: usize,
    pos: usize,
    nodes: Vec<Node>,
    classes: Vec<ClassSet>,
    stack: Vec<Frame>,
    group_count: usize,
}

/// What one item inside `[...]` contributed.
enum ClassItem {
    Single(char),
    Set(Vec<(char, char)>),
}

impl Parser {
    fn new(pattern: &str) -> Self {
        Self {
            units: pattern.char_indices().collect(),
            end_offset: pattern.len(),
            pos: 0,
            nodes: Vec::new(),
            classes: Vec::new(),
            stack: vec![Frame {
                slot: None,
                alternatives: Vec::new(),
                current: Vec::new(),
                open_at: 0,
            }],
            group_count: 0,
        }
    }

    fn char_at(&self, index: usize) -> Option<char> {
        self.units.get(index).map(|&(_, c)| c)
    }

    fn peek(&self) -> Option<char> {
        self.char_at(self.pos)
    }

    fn peek_at(&self, ahead: usize) -> Option<char> {
        self.char_at(self.pos + ahead)
    }

    fn bump(&mut self) -> Option<char> {
        let c = self.peek();
        if c.is_some() {
            self.pos += 1;
        }
        c
    }

    /// Byte offset of the next unread character, or the pattern length at end.
    fn offset(&self) -> usize {
        self.units.get(self.pos).map_or(self.end_offset, |&(o, _)| o)
    }

    fn push(&mut self, node: Node) -> usize {
        self.nodes.push(node);
        self.nodes.len() - 1
    }

    fn push_item(&mut self, id: usize) {
        self.stack.last_mut().expect(FRAME_INVARIANT).current.push(id);
    }

    fn push_class(&mut self, set: ClassSet) {
        self.classes.push(set);
        let id = self.push(Node::Class(self.classes.len() - 1));
        self.push_item(id);
    }

    fn concat(&mut self, items: Vec<usize>) -> usize {
        match items.len() {
            0 => self.push(Node::Empty),
            1 => items[0],
            _ => self.push(Node::Concat(items)),
        }
    }

    fn finish_frame(&mut self, frame: Frame) -> usize {
        let tail = self.concat(frame.current);
        if frame.alternatives.is_empty() {
            tail
        } else {
            let mut alts = frame.alternatives;
            alts.push(tail);
            self.push(Node::Alternate(alts))
        }
    }

    fn run(&mut self) -> TextResult<()> {
        while let Some(c) = self.peek() {
            match c {
                '(' => self.open_group()?,
                ')' => self.close_group()?,
                '|' => self.alternate(),
                '*' => self.suffix_quantifier(0, None)?,
                '+' => self.suffix_quantifier(1, None)?,
                '?' => self.suffix_quantifier(0, Some(1))?,
                '{' => self.brace_quantifier()?,
                '[' => {
                    self.bump();
                    let set = self.parse_class()?;
                    self.push_class(set);
                }
                '.' => {
                    self.bump();
                    let id = self.push(Node::AnyChar);
                    self.push_item(id);
                }
                '^' => {
                    self.bump();
                    let id = self.push(Node::LineStart);
                    self.push_item(id);
                }
                '$' => {
                    self.bump();
                    let id = self.push(Node::LineEnd);
                    self.push_item(id);
                }
                '\\' => self.escape()?,
                _ => {
                    self.bump();
                    let id = self.push(Node::Literal(c));
                    self.push_item(id);
                }
            }
        }
        if self.stack.len() > 1 {
            let at = self.stack.last().expect(FRAME_INVARIANT).open_at;
            return Err(
                TextError::malformed_pattern("unclosed group: `(` has no `)`").at_offset(at)
            );
        }
        Ok(())
    }

    fn alternate(&mut self) {
        self.bump();
        let items = std::mem::take(&mut self.stack.last_mut().expect(FRAME_INVARIANT).current);
        let branch = self.concat(items);
        self.stack.last_mut().expect(FRAME_INVARIANT).alternatives.push(branch);
    }

    fn open_group(&mut self) -> TextResult<()> {
        let at = self.offset();
        self.bump();
        let mut slot = None;
        if self.peek() == Some('?') {
            match self.peek_at(1) {
                Some(':') => {
                    self.bump();
                    self.bump();
                }
                Some('=') => return Err(refuse("lookahead `(?=`").at_offset(at)),
                Some('!') => return Err(refuse("negative lookahead `(?!`").at_offset(at)),
                Some('<') => {
                    return Err(match self.peek_at(2) {
                        Some('=') => refuse("lookbehind `(?<=`"),
                        Some('!') => refuse("negative lookbehind `(?<!`"),
                        _ => refuse("named group `(?<name>`"),
                    }
                    .at_offset(at))
                }
                Some('P') => return Err(refuse("named group `(?P<name>`").at_offset(at)),
                Some('>') => return Err(refuse("atomic group `(?>`").at_offset(at)),
                Some('#') => return Err(refuse("inline comment `(?#`").at_offset(at)),
                Some(flag) => {
                    return Err(refuse(&format!("inline flag group `(?{flag}`")).at_offset(at))
                }
                None => {
                    return Err(TextError::malformed_pattern(
                        "pattern ends after `(?` with no group kind",
                    )
                    .at_offset(at))
                }
            }
        } else {
            self.group_count += 1;
            if self.group_count > MAX_GROUPS {
                return Err(TextError::limit_exceeded(format!(
                    "pattern has more than {MAX_GROUPS} capture groups; each group costs two \
                     slots in every live thread"
                ))
                .at_offset(at));
            }
            slot = Some(self.group_count);
        }
        self.stack.push(Frame { slot, alternatives: Vec::new(), current: Vec::new(), open_at: at });
        Ok(())
    }

    fn close_group(&mut self) -> TextResult<()> {
        let at = self.offset();
        self.bump();
        if self.stack.len() <= 1 {
            return Err(TextError::malformed_pattern("unmatched `)`").at_offset(at));
        }
        let frame = self.stack.pop().expect(FRAME_INVARIANT);
        let slot = frame.slot;
        let child = self.finish_frame(frame);
        let id = self.push(Node::Group { slot, child });
        self.push_item(id);
        Ok(())
    }

    /// Consumes a trailing `?` (lazy) and refuses a trailing `+` (possessive).
    fn take_laziness(&mut self) -> TextResult<bool> {
        match self.peek() {
            Some('?') => {
                self.bump();
                Ok(false)
            }
            Some('+') => {
                let at = self.offset();
                Err(refuse("possessive quantifier `*+` / `++` / `?+`").at_offset(at))
            }
            _ => Ok(true),
        }
    }

    fn suffix_quantifier(&mut self, min: u32, max: Option<u32>) -> TextResult<()> {
        let at = self.offset();
        self.bump();
        let greedy = self.take_laziness()?;
        self.apply_repeat(min, max, greedy, at)
    }

    fn brace_quantifier(&mut self) -> TextResult<()> {
        let at = self.offset();
        match self.scan_repeat_spec()? {
            Some((min, max)) => {
                let greedy = self.take_laziness()?;
                self.apply_repeat(min, max, greedy, at)
            }
            None => {
                // Not a repetition spec, so `{` is an ordinary character. Perl
                // does the same, and a workspace search for `{` should not have
                // to be escaped to work.
                self.bump();
                let id = self.push(Node::Literal('{'));
                self.push_item(id);
                Ok(())
            }
        }
    }

    /// Reads `{n}`, `{n,}` or `{n,m}` starting at the current `{`.
    ///
    /// Returns `Ok(None)` and consumes nothing when the text is not a
    /// repetition spec at all; returns an error only when it is one and is
    /// invalid, so a malformed count is never reinterpreted as literal text.
    fn scan_repeat_spec(&mut self) -> TextResult<Option<(u32, Option<u32>)>> {
        let at = self.offset();
        let mut i = self.pos + 1;
        let (min, after_min) = self.scan_number(i);
        let Some(min) = min else { return Ok(None) };
        i = after_min;
        let max;
        match self.char_at(i) {
            Some('}') => {
                max = Some(min);
                i += 1;
            }
            Some(',') => {
                i += 1;
                let (parsed, after_max) = self.scan_number(i);
                i = after_max;
                if self.char_at(i) != Some('}') {
                    return Ok(None);
                }
                i += 1;
                max = parsed;
            }
            _ => return Ok(None),
        }
        if min > MAX_REPEAT || max.is_some_and(|m| m > MAX_REPEAT) {
            return Err(TextError::limit_exceeded(format!(
                "repetition count exceeds {MAX_REPEAT}; counted repetition is compiled by \
                 duplicating the sub-expression"
            ))
            .at_offset(at));
        }
        if let Some(m) = max {
            if m < min {
                return Err(TextError::malformed_pattern(format!(
                    "repetition `{{{min},{m}}}` has a maximum below its minimum"
                ))
                .at_offset(at));
            }
        }
        self.pos = i;
        Ok(Some((min, max)))
    }

    /// Reads a run of ASCII digits, saturating rather than wrapping so an
    /// absurd count still lands in the `MAX_REPEAT` check instead of aliasing
    /// down to a small legal one.
    fn scan_number(&self, mut i: usize) -> (Option<u32>, usize) {
        let mut value: Option<u32> = None;
        while let Some(c) = self.char_at(i) {
            let Some(d) = c.to_digit(10) else { break };
            value = Some(value.unwrap_or(0).saturating_mul(10).saturating_add(d));
            i += 1;
        }
        (value, i)
    }

    fn apply_repeat(
        &mut self,
        min: u32,
        max: Option<u32>,
        greedy: bool,
        at: usize,
    ) -> TextResult<()> {
        let target = self.stack.last_mut().expect(FRAME_INVARIANT).current.pop();
        let Some(target) = target else {
            return Err(
                TextError::malformed_pattern("quantifier has nothing to repeat").at_offset(at)
            );
        };
        if matches!(self.nodes[target], Node::Repeat { .. }) {
            return Err(TextError::malformed_pattern(
                "quantifier applied directly to another quantifier; wrap the inner one in `(?:...)` \
                 to say which repetition you mean",
            )
            .at_offset(at));
        }
        let id = self.push(Node::Repeat { child: target, min, max, greedy });
        self.push_item(id);
        Ok(())
    }

    fn escape(&mut self) -> TextResult<()> {
        let at = self.offset();
        self.bump();
        let Some(c) = self.bump() else {
            return Err(TextError::malformed_pattern("pattern ends with a lone `\\`").at_offset(at));
        };
        if let Some((ranges, negated)) = shorthand(c) {
            self.push_class(ClassSet { negated, ranges });
            return Ok(());
        }
        let node = match c {
            'b' => Node::WordBoundary(true),
            'B' => Node::WordBoundary(false),
            'n' => Node::Literal('\n'),
            'r' => Node::Literal('\r'),
            't' => Node::Literal('\t'),
            'p' | 'P' => return Err(refuse("Unicode property class `\\p{...}`").at_offset(at)),
            'k' => return Err(refuse("named backreference `\\k<name>`").at_offset(at)),
            '0'..='9' => return Err(refuse(&format!("backreference `\\{c}`")).at_offset(at)),
            _ if c.is_ascii_punctuation() => Node::Literal(c),
            _ => {
                return Err(TextError::malformed_pattern(format!(
                    "unsupported escape `\\{c}`; escaping is only defined for the documented \
                     shorthands and for ASCII punctuation"
                ))
                .at_offset(at))
            }
        };
        let id = self.push(node);
        self.push_item(id);
        Ok(())
    }

    /// Parses the body of `[...]`, with the opening bracket already consumed.
    fn parse_class(&mut self) -> TextResult<ClassSet> {
        let opened_at = self.offset();
        let mut negated = false;
        if self.peek() == Some('^') {
            self.bump();
            negated = true;
        }
        let mut ranges: Vec<(char, char)> = Vec::new();
        let mut first = true;
        loop {
            let at = self.offset();
            let Some(c) = self.bump() else {
                return Err(TextError::malformed_pattern("character class is missing its `]`")
                    .at_offset(opened_at));
            };
            if c == ']' && !first {
                break;
            }
            first = false;
            let item = if c == '\\' { self.class_escape(at)? } else { ClassItem::Single(c) };
            let lo = match item {
                // A shorthand covers many ranges, so it cannot be one end of a
                // range: `[\d-z]` has no meaning a reader would agree on.
                ClassItem::Set(set) => {
                    ranges.extend(set);
                    continue;
                }
                ClassItem::Single(lo) => lo,
            };
            // `-` is a range only with something on both sides; `[a-]` and
            // `[-a]` are literal hyphens, matching every other engine.
            let is_range = self.peek() == Some('-')
                && self.peek_at(1).is_some()
                && self.peek_at(1) != Some(']');
            if !is_range {
                ranges.push((lo, lo));
                continue;
            }
            self.bump();
            let hi_at = self.offset();
            let Some(hc) = self.bump() else {
                return Err(TextError::malformed_pattern("character class is missing its `]`")
                    .at_offset(opened_at));
            };
            let hi =
                match if hc == '\\' { self.class_escape(hi_at)? } else { ClassItem::Single(hc) } {
                    ClassItem::Single(hi) => hi,
                    ClassItem::Set(_) => {
                        return Err(TextError::malformed_pattern(
                            "a class shorthand cannot be the upper end of a range",
                        )
                        .at_offset(hi_at))
                    }
                };
            if hi < lo {
                return Err(TextError::malformed_pattern(format!(
                    "character range `{lo}-{hi}` runs backwards"
                ))
                .at_offset(hi_at));
            }
            ranges.push((lo, hi));
        }
        Ok(ClassSet { negated, ranges })
    }

    /// Parses one escape inside `[...]`, with the backslash already consumed.
    fn class_escape(&mut self, at: usize) -> TextResult<ClassItem> {
        let Some(c) = self.bump() else {
            return Err(TextError::malformed_pattern(
                "pattern ends with a lone `\\` inside a character class",
            )
            .at_offset(at));
        };
        if let Some((ranges, negated)) = shorthand(c) {
            // A negated shorthand has to be materialised as its complement:
            // the class's own negation flag applies to the whole union, so
            // reusing it here would make `[^\D]` mean the wrong thing.
            return Ok(ClassItem::Set(if negated { complement(&ranges) } else { ranges }));
        }
        match c {
            'n' => Ok(ClassItem::Single('\n')),
            'r' => Ok(ClassItem::Single('\r')),
            't' => Ok(ClassItem::Single('\t')),
            'p' | 'P' => Err(refuse("Unicode property class `\\p{...}`").at_offset(at)),
            'b' | 'B' => Err(TextError::malformed_pattern(format!(
                "`\\{c}` is a zero-width assertion and has no meaning inside a character class"
            ))
            .at_offset(at)),
            '0'..='9' => {
                Err(refuse(&format!("numeric escape `\\{c}` in a character class")).at_offset(at))
            }
            _ if c.is_ascii_punctuation() => Ok(ClassItem::Single(c)),
            _ => Err(TextError::malformed_pattern(format!(
                "unsupported escape `\\{c}` in a character class"
            ))
            .at_offset(at)),
        }
    }
}

fn parse(pattern: &str) -> TextResult<Ast> {
    let mut parser = Parser::new(pattern);
    parser.run()?;
    let root_frame = parser.stack.pop().expect(FRAME_INVARIANT);
    let root = parser.finish_frame(root_frame);
    Ok(Ast { nodes: parser.nodes, classes: parser.classes, root, group_count: parser.group_count })
}

// ------------------------------------------------------------------- program

/// One NFA instruction.
///
/// `Split` and `Jump` are the only control flow, and both are epsilon
/// transitions resolved while a thread is added to a list. That is what keeps
/// the per-codepoint loop free of any branching that depends on the pattern's
/// shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Inst {
    Char(char),
    Any,
    Class(usize),
    /// Two successors in priority order: the first is preferred, which is how
    /// greedy and lazy quantifiers are distinguished.
    Split(usize, usize),
    Jump(usize),
    /// Record the current offset in capture slot `n`.
    Save(usize),
    LineStart,
    LineEnd,
    /// `true` for `\b`, `false` for `\B`.
    WordBoundary(bool),
    Match,
}

#[derive(Debug, Clone)]
struct Program {
    insts: Vec<Inst>,
    classes: Vec<ClassSet>,
    slots: usize,
    case_insensitive: bool,
    multi_line: bool,
    dot_matches_newline: bool,
}

/// A unit of pending compilation work.
///
/// Lowering is driven by this explicit stack rather than by recursion for the
/// same reason the AST is an arena: nesting depth comes from attacker-supplied
/// text, and blowing the native stack is a crash, not a refusal.
enum Task {
    Node(usize),
    Emit(Inst),
    /// Point every listed `Jump` at the current program counter.
    PatchJumps(Vec<usize>),
    AltBranch {
        alts: Vec<usize>,
        next: usize,
        jumps: Vec<usize>,
    },
    AltAfter {
        alts: Vec<usize>,
        next: usize,
        jumps: Vec<usize>,
        split: usize,
    },
    StarTail {
        split: usize,
        greedy: bool,
    },
    PlusStart {
        child: usize,
        greedy: bool,
    },
    PlusTail {
        start: usize,
        greedy: bool,
    },
    OptChain {
        child: usize,
        remaining: u32,
        greedy: bool,
        exits: Vec<usize>,
    },
}

/// Placeholder for a branch target that a later task will patch. Any surviving
/// placeholder is caught by the validation pass, so it can never reach the VM.
const UNPATCHED: usize = usize::MAX;

struct Compiler {
    insts: Vec<Inst>,
}

impl Compiler {
    fn emit(&mut self, inst: Inst) -> TextResult<usize> {
        if self.insts.len() >= MAX_PROGRAM {
            return Err(TextError::limit_exceeded(format!(
                "pattern compiles to more than {MAX_PROGRAM} NFA states; simulation cost is \
                 states times codepoints, so an enormous program defeats the linear bound"
            )));
        }
        self.insts.push(inst);
        Ok(self.insts.len() - 1)
    }

    fn pc(&self) -> usize {
        self.insts.len()
    }

    /// Emits the split that guards a repetition body: greedy prefers the body,
    /// lazy prefers the exit, and that preference order is the entire
    /// difference between `a*` and `a*?`.
    fn emit_guard(&mut self, greedy: bool) -> TextResult<usize> {
        let at = self.pc();
        let body = at + 1;
        let inst = if greedy { Inst::Split(body, UNPATCHED) } else { Inst::Split(UNPATCHED, body) };
        self.emit(inst)?;
        Ok(at)
    }

    fn patch_exit(&mut self, split: usize, greedy: bool, target: usize) {
        if let Some(Inst::Split(a, b)) = self.insts.get_mut(split) {
            if greedy {
                *b = target;
            } else {
                *a = target;
            }
        }
    }
}

fn compile(ast: &Ast, options: &RegexOptions) -> TextResult<Program> {
    let mut c = Compiler { insts: Vec::new() };
    c.emit(Inst::Save(0))?;
    // Popped last-in-first-out: the root body, then the closing save, then the
    // accept. Every forward patch therefore has a real instruction to land on.
    let mut tasks = vec![Task::Emit(Inst::Match), Task::Emit(Inst::Save(1)), Task::Node(ast.root)];

    while let Some(task) = tasks.pop() {
        match task {
            Task::Emit(inst) => {
                c.emit(inst)?;
            }
            Task::PatchJumps(jumps) => {
                let target = c.pc();
                for jump in jumps {
                    if let Some(Inst::Jump(t)) = c.insts.get_mut(jump) {
                        *t = target;
                    }
                }
            }
            Task::AltBranch { alts, next, jumps } => {
                if alts.is_empty() {
                    continue;
                }
                if next + 1 >= alts.len() {
                    let last = alts[next];
                    tasks.push(Task::PatchJumps(jumps));
                    tasks.push(Task::Node(last));
                } else {
                    let branch = alts[next];
                    let split = c.pc();
                    c.emit(Inst::Split(split + 1, UNPATCHED))?;
                    tasks.push(Task::AltAfter { alts, next, jumps, split });
                    tasks.push(Task::Node(branch));
                }
            }
            Task::AltAfter { alts, next, mut jumps, split } => {
                let jump = c.emit(Inst::Jump(UNPATCHED))?;
                jumps.push(jump);
                let target = c.pc();
                if let Some(Inst::Split(_, second)) = c.insts.get_mut(split) {
                    *second = target;
                }
                tasks.push(Task::AltBranch { alts, next: next + 1, jumps });
            }
            Task::StarTail { split, greedy } => {
                c.emit(Inst::Jump(split))?;
                let target = c.pc();
                c.patch_exit(split, greedy, target);
            }
            Task::PlusStart { child, greedy } => {
                let start = c.pc();
                tasks.push(Task::PlusTail { start, greedy });
                tasks.push(Task::Node(child));
            }
            Task::PlusTail { start, greedy } => {
                let at = c.pc();
                let after = at + 1;
                let inst =
                    if greedy { Inst::Split(start, after) } else { Inst::Split(after, start) };
                c.emit(inst)?;
            }
            Task::OptChain { child, remaining, greedy, mut exits } => {
                if remaining == 0 {
                    let target = c.pc();
                    for split in exits {
                        c.patch_exit(split, greedy, target);
                    }
                } else {
                    let split = c.emit_guard(greedy)?;
                    exits.push(split);
                    tasks.push(Task::OptChain { child, remaining: remaining - 1, greedy, exits });
                    tasks.push(Task::Node(child));
                }
            }
            Task::Node(id) => match &ast.nodes[id] {
                Node::Empty => {}
                Node::Literal(ch) => {
                    let ch = *ch;
                    c.emit(Inst::Char(ch))?;
                }
                Node::AnyChar => {
                    c.emit(Inst::Any)?;
                }
                Node::Class(k) => {
                    let k = *k;
                    c.emit(Inst::Class(k))?;
                }
                Node::LineStart => {
                    c.emit(Inst::LineStart)?;
                }
                Node::LineEnd => {
                    c.emit(Inst::LineEnd)?;
                }
                Node::WordBoundary(want) => {
                    let want = *want;
                    c.emit(Inst::WordBoundary(want))?;
                }
                Node::Group { slot, child } => {
                    let (slot, child) = (*slot, *child);
                    match slot {
                        Some(group) => {
                            c.emit(Inst::Save(2 * group))?;
                            tasks.push(Task::Emit(Inst::Save(2 * group + 1)));
                            tasks.push(Task::Node(child));
                        }
                        None => tasks.push(Task::Node(child)),
                    }
                }
                Node::Concat(items) => {
                    for &item in items.iter().rev() {
                        tasks.push(Task::Node(item));
                    }
                }
                Node::Alternate(alts) => {
                    tasks.push(Task::AltBranch { alts: alts.clone(), next: 0, jumps: Vec::new() });
                }
                Node::Repeat { child, min, max, greedy } => {
                    let (child, min, max, greedy) = (*child, *min, *max, *greedy);
                    match max {
                        // `x{n,m}` is n mandatory copies followed by (m-n)
                        // nested optional copies. Nesting, rather than a flat
                        // run of `x?`, is what makes the preference order match
                        // a Perl-style engine's.
                        Some(m) => {
                            if m > min {
                                tasks.push(Task::OptChain {
                                    child,
                                    remaining: m - min,
                                    greedy,
                                    exits: Vec::new(),
                                });
                            }
                            for _ in 0..min {
                                tasks.push(Task::Node(child));
                            }
                        }
                        None if min == 0 => {
                            let split = c.emit_guard(greedy)?;
                            tasks.push(Task::StarTail { split, greedy });
                            tasks.push(Task::Node(child));
                        }
                        // `x{n,}` is (n-1) mandatory copies followed by `x+`.
                        None => {
                            tasks.push(Task::PlusStart { child, greedy });
                            for _ in 0..(min - 1) {
                                tasks.push(Task::Node(child));
                            }
                        }
                    }
                }
            },
        }
    }

    let len = c.insts.len();
    let resolved = c.insts.iter().all(|inst| match inst {
        Inst::Split(a, b) => *a < len && *b < len,
        Inst::Jump(t) => *t < len,
        _ => true,
    });
    if !resolved {
        return Err(TextError::malformed_pattern(
            "internal: compiled program has an unresolved branch target",
        ));
    }

    Ok(Program {
        insts: c.insts,
        classes: ast.classes.clone(),
        slots: 2 * (ast.group_count + 1),
        case_insensitive: options.case_insensitive,
        multi_line: options.multi_line,
        dot_matches_newline: options.dot_matches_newline,
    })
}

// ------------------------------------------------------------------- pike vm

/// Capture slots for one thread: `2 * (groups + 1)` offsets, even index open,
/// odd index close.
type Caps = Vec<Option<usize>>;

/// The epsilon-closure worklist. LIFO order reproduces the depth-first,
/// highest-priority-first walk a recursive `add_thread` would perform, which is
/// what makes the result leftmost-first rather than merely correct.
type EpsilonStack = Vec<(usize, Rc<Caps>)>;

#[derive(Clone)]
struct Thread {
    pc: usize,
    /// Shared until written, so spawning a thread that never records a capture
    /// costs a refcount bump rather than a slot-vector copy.
    caps: Rc<Caps>,
}

/// The threads alive at one input position, with a generation-stamped set that
/// keeps a program counter from being added twice.
///
/// That deduplication is what bounds the simulation: it caps the list at the
/// program size and, incidentally, makes `(a*)*` terminate instead of looping
/// forever through an empty body.
#[derive(Default)]
struct ThreadList {
    dense: Vec<Thread>,
    marks: Vec<usize>,
    generation: usize,
}

impl ThreadList {
    fn new(states: usize) -> Self {
        // Marks start at 0 and the generation at 1 so nothing looks visited
        // before the first sweep.
        Self { dense: Vec::new(), marks: vec![0; states], generation: 1 }
    }

    fn clear(&mut self) {
        self.dense.clear();
        self.generation += 1;
    }

    fn visited(&self, pc: usize) -> bool {
        self.marks.get(pc) == Some(&self.generation)
    }

    fn mark(&mut self, pc: usize) {
        if let Some(slot) = self.marks.get_mut(pc) {
            *slot = self.generation;
        }
    }
}

struct RunOutcome {
    matched: Option<Rc<Caps>>,
    exhausted: bool,
}

struct Vm<'a> {
    prog: &'a Program,
    subject: &'a str,
    budget: usize,
    steps: usize,
    clist: ThreadList,
    nlist: ThreadList,
    scratch: EpsilonStack,
}

impl<'a> Vm<'a> {
    fn new(prog: &'a Program, subject: &'a str, budget: usize) -> Self {
        let states = prog.insts.len();
        Self {
            prog,
            subject,
            budget,
            steps: 0,
            clist: ThreadList::new(states),
            nlist: ThreadList::new(states),
            scratch: Vec::new(),
        }
    }

    fn take_step(&mut self) -> bool {
        if self.steps >= self.budget {
            return false;
        }
        self.steps += 1;
        true
    }

    fn at_line_start(&self, pos: usize) -> bool {
        pos == 0 || (self.prog.multi_line && self.subject[..pos].ends_with('\n'))
    }

    /// End of subject, or — in multi-line mode — immediately before a line
    /// terminator.
    ///
    /// `\r\n` counts as a terminator, not just `\n`. A file checked out on
    /// Windows would otherwise fail every `$` in the pattern for a reason the
    /// author cannot see in their editor, which is a worse failure than the
    /// small deviation from a `\n`-only engine.
    fn at_line_end(&self, pos: usize) -> bool {
        if pos == self.subject.len() {
            return true;
        }
        if !self.prog.multi_line {
            return false;
        }
        let rest = &self.subject[pos..];
        rest.starts_with('\n') || rest.starts_with("\r\n")
    }

    fn at_word_boundary(&self, pos: usize) -> bool {
        let before = self.subject[..pos].chars().next_back().is_some_and(is_word_char);
        let after = self.subject[pos..].chars().next().is_some_and(is_word_char);
        before != after
    }

    fn char_eq(&self, want: char, got: char) -> bool {
        want == got || (self.prog.case_insensitive && chars_equal_fold(want, got))
    }

    fn consumes(&self, inst: Inst, c: char) -> bool {
        match inst {
            Inst::Char(want) => self.char_eq(want, c),
            Inst::Any => self.prog.dot_matches_newline || c != '\n',
            Inst::Class(k) => self
                .prog
                .classes
                .get(k)
                .is_some_and(|set| class_matches(set, c, self.prog.case_insensitive)),
            _ => false,
        }
    }

    /// Follows epsilon transitions from `pc` and files every consuming
    /// instruction it reaches into `list`.
    ///
    /// Returns `false` when the step budget ran out mid-closure; the caller
    /// must abandon the run rather than report a partial answer as complete.
    fn add(&mut self, list: &mut ThreadList, pc: usize, pos: usize, caps: Rc<Caps>) -> bool {
        let mut stack = std::mem::take(&mut self.scratch);
        stack.clear();
        stack.push((pc, caps));
        let mut ok = true;
        while let Some((pc, caps)) = stack.pop() {
            // Charged only for a state actually entered, never for a duplicate
            // that the visited set rejects. That keeps the debit equal to the
            // work done and holds the closure to at most one step per NFA state
            // per input position.
            if list.visited(pc) {
                continue;
            }
            if !self.take_step() {
                ok = false;
                break;
            }
            list.mark(pc);
            let Some(inst) = self.prog.insts.get(pc).copied() else { continue };
            match inst {
                Inst::Jump(target) => stack.push((target, caps)),
                Inst::Split(first, second) => {
                    // Pushed second-then-first so the preferred branch is
                    // popped, and fully explored, before the fallback.
                    stack.push((second, Rc::clone(&caps)));
                    stack.push((first, caps));
                }
                Inst::Save(slot) => {
                    let mut next = caps;
                    if slot < self.prog.slots {
                        Rc::make_mut(&mut next)[slot] = Some(pos);
                    }
                    stack.push((pc + 1, next));
                }
                Inst::LineStart => {
                    if self.at_line_start(pos) {
                        stack.push((pc + 1, caps));
                    }
                }
                Inst::LineEnd => {
                    if self.at_line_end(pos) {
                        stack.push((pc + 1, caps));
                    }
                }
                Inst::WordBoundary(want) => {
                    if self.at_word_boundary(pos) == want {
                        stack.push((pc + 1, caps));
                    }
                }
                Inst::Char(_) | Inst::Any | Inst::Class(_) | Inst::Match => {
                    list.dense.push(Thread { pc, caps });
                }
            }
        }
        self.scratch = stack;
        ok
    }

    /// Runs the simulation once from byte offset `start`.
    ///
    /// A new start thread is seeded at every position until something matches,
    /// which is what makes the result leftmost; within a position, threads are
    /// ordered by the priority the splits assigned, and reaching `Match`
    /// discards every lower-priority thread in the current list, which is what
    /// makes it leftmost-*first* rather than leftmost-longest.
    fn run(&mut self, start: usize, anchored: bool) -> RunOutcome {
        let mut clist = std::mem::take(&mut self.clist);
        let mut nlist = std::mem::take(&mut self.nlist);
        clist.clear();
        nlist.clear();

        let mut matched: Option<Rc<Caps>> = None;
        let mut exhausted = false;
        let mut pos = start;

        loop {
            if matched.is_none() && (!anchored || pos == start) {
                let caps: Rc<Caps> = Rc::new(vec![None; self.prog.slots]);
                if !self.add(&mut clist, 0, pos, caps) {
                    exhausted = true;
                    break;
                }
            }
            // With nothing alive and no way to seed again, further positions
            // cannot change the answer.
            if clist.dense.is_empty() && (matched.is_some() || anchored) {
                break;
            }
            let cur = self.subject[pos..].chars().next();
            let mut i = 0;
            while i < clist.dense.len() {
                if !self.take_step() {
                    exhausted = true;
                    break;
                }
                let thread = clist.dense[i].clone();
                i += 1;
                let Some(inst) = self.prog.insts.get(thread.pc).copied() else { continue };
                if inst == Inst::Match {
                    matched = Some(thread.caps);
                    break;
                }
                let Some(c) = cur else { continue };
                if self.consumes(inst, c)
                    && !self.add(&mut nlist, thread.pc + 1, pos + c.len_utf8(), thread.caps)
                {
                    exhausted = true;
                    break;
                }
            }
            if exhausted {
                break;
            }
            std::mem::swap(&mut clist, &mut nlist);
            nlist.clear();
            match cur {
                Some(c) => pos += c.len_utf8(),
                None => break,
            }
        }

        self.clist = clist;
        self.nlist = nlist;
        RunOutcome { matched, exhausted }
    }
}

/// Turns a thread's slot vector into a [`Match`], dropping groups that never
/// closed (an alternative that lost, or a repetition that never ran).
fn build_match(caps: &Caps, group_count: usize) -> Option<Match> {
    let start = caps.first().copied().flatten()?;
    let end = caps.get(1).copied().flatten()?;
    if end < start {
        return None;
    }
    let mut groups = Vec::with_capacity(group_count + 1);
    groups.push(Some(ByteSpan::new(start, end)));
    for group in 1..=group_count {
        let open = caps.get(2 * group).copied().flatten();
        let close = caps.get(2 * group + 1).copied().flatten();
        groups.push(match (open, close) {
            (Some(open), Some(close)) if close >= open => Some(ByteSpan::new(open, close)),
            _ => None,
        });
    }
    Some(Match { span: ByteSpan::new(start, end), groups })
}

fn budget_error(budget: usize) -> TextError {
    TextError::limit_exceeded(format!(
        "regex step budget of {budget} was exhausted; raise maxRegexStepsPerByte or narrow the \
         pattern, but note that a budget large enough for any pattern is no budget at all"
    ))
}

// -------------------------------------------------------------- public engine

/// A compiled pattern, ready to run against any subject under any limits.
///
/// Compilation is where every refusal happens — unsupported constructs, group
/// count, program size — so holding a `Regex` is proof that matching with it is
/// bounded. The options it was built with are baked in; there is deliberately
/// no way to match "the same regex, case-insensitively this time".
#[derive(Debug, Clone)]
pub struct Regex {
    pattern: String,
    prog: Program,
    group_count: usize,
    anchored: bool,
}

impl Regex {
    /// Whether the pattern occurs anywhere in `subject`.
    ///
    /// Returns [`crate::TextErrorCode::LimitExceeded`] instead of a `false` when
    /// the step budget runs out: "not found" and "gave up looking" are
    /// different answers, and a caller that conflates them will happily report
    /// a file as clean because the search was too expensive.
    pub fn is_match(&self, subject: &str, limits: &TextLimits) -> TextResult<bool> {
        limits.check_document(subject.len())?;
        let budget = limits.regex_step_budget(subject.len());
        let mut vm = Vm::new(&self.prog, subject, budget);
        let outcome = vm.run(0, self.anchored);
        if outcome.exhausted {
            return Err(budget_error(budget));
        }
        Ok(outcome.matched.is_some())
    }

    /// The leftmost-first match, with its capture groups.
    ///
    /// Fails with [`crate::TextErrorCode::LimitExceeded`] on budget exhaustion,
    /// for the same reason [`Regex::is_match`] does.
    pub fn find_first(&self, subject: &str, limits: &TextLimits) -> TextResult<Option<Match>> {
        limits.check_document(subject.len())?;
        let budget = limits.regex_step_budget(subject.len());
        let mut vm = Vm::new(&self.prog, subject, budget);
        let outcome = vm.run(0, self.anchored);
        if outcome.exhausted {
            return Err(budget_error(budget));
        }
        Ok(outcome.matched.and_then(|caps| build_match(&caps, self.group_count)))
    }

    /// Every non-overlapping match, left to right.
    ///
    /// Unlike the single-match entry points this reports exhaustion in the
    /// result rather than as an error, because a partial list of matches is
    /// still useful — provided the caller checks
    /// [`crate::search::MatchTermination`] before treating it as complete. The
    /// step budget is shared across the whole scan, not renewed per match, so a
    /// pattern that is cheap once but rescanned thousands of times is still
    /// bounded. An empty match advances the cursor by one codepoint, which is
    /// what stops `a*` from finding the empty string at offset zero forever.
    pub fn find_all(&self, subject: &str, limits: &TextLimits) -> TextResult<Scan> {
        self.find_all_filtered(subject, limits, |_| true)
    }

    /// How many capture groups the pattern declares, not counting group 0.
    ///
    /// Callers size their own slot handling from this; it is capped at 32
    /// because every group costs two entries in every live thread's vector.
    pub fn group_count(&self) -> usize {
        self.group_count
    }

    /// The pattern text this was compiled from, kept verbatim so an error
    /// report can quote what the caller actually asked for.
    pub fn pattern(&self) -> &str {
        &self.pattern
    }
}

/// Parses and lowers `pattern` into a bounded NFA program.
///
/// Every way this engine can refuse work lives here: oversized patterns,
/// unsupported constructs, too many groups, absurd repetition counts, and
/// programs too large to simulate cheaply. Matching later can only run out of
/// step budget — it cannot discover that the pattern was unsupported after it
/// has already been accepted.
pub fn compile_regex(
    pattern: &str,
    options: &RegexOptions,
    limits: &TextLimits,
) -> TextResult<Regex> {
    limits.check_pattern(pattern.len())?;
    let ast = parse(pattern)?;
    let prog = compile(&ast, options)?;
    Ok(Regex {
        pattern: pattern.to_string(),
        prog,
        group_count: ast.group_count,
        anchored: options.anchored,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::TextErrorCode;

    fn opts() -> RegexOptions {
        RegexOptions::default()
    }

    fn re(pattern: &str) -> Regex {
        compile_regex(pattern, &opts(), &TextLimits::DEFAULT).expect("pattern should compile")
    }

    fn re_with(pattern: &str, options: RegexOptions) -> Regex {
        compile_regex(pattern, &options, &TextLimits::DEFAULT).expect("pattern should compile")
    }

    fn first(pattern: &str, subject: &str) -> Option<(usize, usize)> {
        re(pattern)
            .find_first(subject, &TextLimits::DEFAULT)
            .expect("search should stay in budget")
            .map(|m| (m.span.start, m.span.end))
    }

    fn first_text<'a>(pattern: &str, subject: &'a str) -> Option<&'a str> {
        first(pattern, subject).map(|(s, e)| &subject[s..e])
    }

    fn all(pattern: &str, subject: &str) -> Vec<(usize, usize)> {
        let scan = re(pattern).find_all(subject, &TextLimits::DEFAULT).expect("scan");
        assert!(scan.is_complete(), "expected a complete scan, got {:?}", scan.termination);
        scan.matches.iter().map(|m| (m.span.start, m.span.end)).collect()
    }

    fn matches(pattern: &str, subject: &str) -> bool {
        re(pattern).is_match(subject, &TextLimits::DEFAULT).expect("match should stay in budget")
    }

    fn compile_err(pattern: &str) -> TextError {
        compile_regex(pattern, &opts(), &TextLimits::DEFAULT)
            .expect_err("pattern should be refused")
    }

    // ---------------------------------------------------------------- parsing

    #[test]
    fn literal_matches_and_reports_byte_span() {
        assert_eq!(first("world", "hello world"), Some((6, 11)));
        assert_eq!(first("zzz", "hello world"), None);
    }

    #[test]
    fn empty_pattern_matches_empty_string_at_every_position() {
        assert_eq!(first("", ""), Some((0, 0)));
        assert_eq!(all("", "ab"), vec![(0, 0), (1, 1), (2, 2)]);
    }

    #[test]
    fn empty_subject_is_not_an_error() {
        assert!(!matches("a", ""));
        assert_eq!(first("a*", ""), Some((0, 0)));
        let scan = re("a").find_all("", &TextLimits::DEFAULT).expect("scan");
        assert!(scan.is_empty());
        assert!(scan.is_complete());
    }

    #[test]
    fn dot_matches_one_codepoint_but_not_newline() {
        assert_eq!(first(".", "abc"), Some((0, 1)));
        assert!(!matches("a.c", "a\nc"));
        let re = re_with("a.c", RegexOptions { dot_matches_newline: true, ..opts() });
        assert!(re.is_match("a\nc", &TextLimits::DEFAULT).expect("budget"));
    }

    #[test]
    fn alternation_prefers_the_left_branch() {
        assert_eq!(first("a|ab", "ab"), Some((0, 1)));
        assert_eq!(first("ab|a", "ab"), Some((0, 2)));
        // Leftmost wins over branch order: `ab` starts earlier than `b`.
        assert_eq!(first("b|ab", "ab"), Some((0, 2)));
    }

    #[test]
    fn alternation_with_an_empty_branch() {
        assert_eq!(first("a|", "b"), Some((0, 0)));
        assert_eq!(first("|a", "a"), Some((0, 0)));
        assert_eq!(first("(?:foo|bar|baz)", "quux baz"), Some((5, 8)));
    }

    #[test]
    fn greedy_and_lazy_quantifiers_differ() {
        assert_eq!(first_text("<.*>", "<a><b>"), Some("<a><b>"));
        assert_eq!(first_text("<.*?>", "<a><b>"), Some("<a>"));
        assert_eq!(first_text("a+", "aaa"), Some("aaa"));
        assert_eq!(first_text("a+?", "aaa"), Some("a"));
        assert_eq!(first_text("a?", "aaa"), Some("a"));
        assert_eq!(first_text("a??", "aaa"), Some(""));
    }

    #[test]
    fn star_matches_zero_occurrences() {
        assert_eq!(first("ab*c", "ac"), Some((0, 2)));
        assert_eq!(first("ab*c", "abbbc"), Some((0, 5)));
        assert_eq!(first_text("a*", "bbb"), Some(""));
    }

    #[test]
    fn counted_repetition_exact_open_and_bounded() {
        assert_eq!(first_text("a{3}", "aaaa"), Some("aaa"));
        assert!(!matches("^a{3}$", "aa"));
        assert_eq!(first_text("a{2,}", "aaaa"), Some("aaaa"));
        assert_eq!(first_text("a{2,3}", "aaaaa"), Some("aaa"));
        assert_eq!(first_text("a{2,3}?", "aaaaa"), Some("aa"));
        assert_eq!(first_text("a{0}", "aaa"), Some(""));
        assert_eq!(first_text("(?:ab){2}", "ababab"), Some("abab"));
    }

    #[test]
    fn counted_repetition_needs_the_minimum() {
        assert_eq!(first("a{3}", "aa"), None);
        assert_eq!(first("a{3,}", "aa"), None);
    }

    #[test]
    fn brace_that_is_not_a_repetition_is_a_literal() {
        assert_eq!(first_text("a{b}", "xa{b}y"), Some("a{b}"));
        assert_eq!(first_text("a{", "a{"), Some("a{"));
        assert_eq!(first_text("a{2", "a{2"), Some("a{2"));
        assert_eq!(first_text(r"\{2\}", "{2}"), Some("{2}"));
    }

    #[test]
    fn groups_capture_and_non_capturing_groups_do_not() {
        let compiled = re(r"(\w+)@(\w+)");
        assert_eq!(compiled.group_count(), 2);
        let found = compiled
            .find_first("mail: user@host done", &TextLimits::DEFAULT)
            .expect("budget")
            .expect("match");
        assert_eq!(found.text("mail: user@host done"), Some("user@host"));
        assert_eq!(found.group(1, "mail: user@host done"), Some("user"));
        assert_eq!(found.group(2, "mail: user@host done"), Some("host"));

        let compiled = re(r"(?:\w+)@(\w+)");
        assert_eq!(compiled.group_count(), 1);
    }

    #[test]
    fn a_group_that_never_ran_reports_none() {
        let compiled = re("(a)|(b)");
        let found = compiled.find_first("b", &TextLimits::DEFAULT).expect("budget").expect("match");
        assert_eq!(found.groups[1], None);
        assert_eq!(found.groups[2], Some(ByteSpan::new(0, 1)));
    }

    #[test]
    fn repeated_group_captures_the_last_iteration() {
        let compiled = re("(?:(a)|(b))+");
        let found =
            compiled.find_first("ab", &TextLimits::DEFAULT).expect("budget").expect("match");
        assert_eq!(found.span, ByteSpan::new(0, 2));
        assert_eq!(found.group(2, "ab"), Some("b"));
    }

    #[test]
    fn nested_groups_report_both_levels() {
        let compiled = re("((a)(b))c");
        let found = compiled.find_first("abc", &TextLimits::DEFAULT).expect("budget").expect("m");
        assert_eq!(found.group(1, "abc"), Some("ab"));
        assert_eq!(found.group(2, "abc"), Some("a"));
        assert_eq!(found.group(3, "abc"), Some("b"));
    }

    // ------------------------------------------------------- character classes

    #[test]
    fn class_ranges_negation_and_literals() {
        assert_eq!(first("[a-z]+", "12abc34"), Some((2, 5)));
        assert_eq!(first("[^a-z]+", "abc12def"), Some((3, 5)));
        assert_eq!(first_text("[abc]", "zzzb"), Some("b"));
        assert_eq!(first_text(r"[\]]", "x]y"), Some("]"));
        assert_eq!(first_text("[]]", "x]y"), Some("]"));
        assert_eq!(first_text("[-a]", "-"), Some("-"));
        assert_eq!(first_text("[a-]", "-"), Some("-"));
        assert_eq!(first_text(r"[a\-c]", "-"), Some("-"));
        assert!(!matches(r"[a\-c]", "b"));
    }

    #[test]
    fn class_shorthands_and_their_negations() {
        assert_eq!(first_text(r"\d+", "abc123"), Some("123"));
        assert_eq!(first_text(r"\D+", "123abc"), Some("abc"));
        assert_eq!(first_text(r"\w+", "  hi_1 "), Some("hi_1"));
        assert_eq!(first_text(r"\W+", "ab  cd"), Some("  "));
        assert_eq!(first_text(r"\s+", "a \t b"), Some(" \t "));
        assert_eq!(first_text(r"\S+", "  ab  "), Some("ab"));
    }

    #[test]
    fn shorthand_inside_a_class_unions_correctly() {
        assert_eq!(first_text(r"[\d_]+", "ab_12cd"), Some("_12"));
        assert!(matches(r"[\D]", "x"));
        assert!(!matches(r"[\D]", "5"));
        // Double negation: `[^\D]` is the digits again.
        assert!(matches(r"[^\D]", "5"));
        assert!(!matches(r"[^\D]", "x"));
    }

    #[test]
    fn class_escapes_for_control_characters() {
        assert!(matches(r"[\n\t]", "\t"));
        assert!(matches(r"[\r]", "\r"));
        assert!(!matches(r"[\n\t]", "x"));
    }

    #[test]
    fn negated_class_still_respects_case_folding() {
        let compiled = re_with("[^a]", RegexOptions { case_insensitive: true, ..opts() });
        assert!(!compiled.is_match("A", &TextLimits::DEFAULT).expect("budget"));
        assert!(compiled.is_match("b", &TextLimits::DEFAULT).expect("budget"));
    }

    // ------------------------------------------------------------- assertions

    #[test]
    fn anchors_are_subject_relative_by_default() {
        assert!(matches("^abc$", "abc"));
        assert!(!matches("^bc", "abc"));
        assert!(!matches("^b", "a\nb"));
        assert!(!matches("a$", "a\nb"));
        assert_eq!(first("^", "abc"), Some((0, 0)));
    }

    #[test]
    fn anchors_are_line_relative_under_multi_line() {
        let compiled = re_with("^b$", RegexOptions { multi_line: true, ..opts() });
        assert!(compiled.is_match("a\nb\nc", &TextLimits::DEFAULT).expect("budget"));
        let scan = re_with(r"^\w+", RegexOptions { multi_line: true, ..opts() })
            .find_all("one\ntwo\nthree", &TextLimits::DEFAULT)
            .expect("scan");
        assert_eq!(scan.len(), 3);
    }

    #[test]
    fn multi_line_end_anchor_tolerates_crlf() {
        let compiled = re_with("^b$", RegexOptions { multi_line: true, ..opts() });
        assert!(compiled.is_match("a\r\nb\r\nc", &TextLimits::DEFAULT).expect("budget"));
        let found = compiled
            .find_first("a\r\nb\r\nc", &TextLimits::DEFAULT)
            .expect("budget")
            .expect("match");
        assert_eq!(found.span, ByteSpan::new(3, 4));
    }

    #[test]
    fn crlf_can_be_matched_explicitly() {
        assert_eq!(all(r"\r\n", "a\r\nb\r\n"), vec![(1, 3), (4, 6)]);
        assert_eq!(first_text(r"[^\r\n]+", "\r\nabc\r\n"), Some("abc"));
    }

    #[test]
    fn word_boundaries_are_zero_width() {
        assert_eq!(first(r"\bcat\b", "a cat here"), Some((2, 5)));
        assert!(!matches(r"\bcat\b", "concatenate"));
        assert!(matches(r"\Bcat\B", "concatenate"));
        assert_eq!(first(r"\b", "  hi"), Some((2, 2)));
        assert!(!matches(r"\b", "   "));
        assert!(matches(r"\B", "   "));
    }

    #[test]
    fn word_boundary_at_the_edges_of_the_subject() {
        assert!(matches(r"\bab", "ab"));
        assert!(matches(r"ab\b", "ab"));
        assert!(matches(r"\B", "  "));
        // `\B` is the exact negation of `\b`, with no special case for an empty
        // subject: neither side of offset zero holds a word character, so the
        // position is not a boundary and `\B` holds. Engines that special-case
        // this disagree with each other; being the plain negation is at least
        // predictable.
        assert!(!matches(r"\b", ""));
        assert!(matches(r"\B", ""));
    }

    // ------------------------------------------------------------ case folding

    #[test]
    fn case_insensitive_folds_literals_and_classes() {
        let compiled = re_with("hello", RegexOptions { case_insensitive: true, ..opts() });
        assert!(compiled.is_match("HeLLo", &TextLimits::DEFAULT).expect("budget"));
        let compiled = re_with("[a-f]+", RegexOptions { case_insensitive: true, ..opts() });
        let found = compiled.find_first("XYZBEEF", &TextLimits::DEFAULT).expect("b").expect("m");
        assert_eq!(found.text("XYZBEEF"), Some("BEEF"));
    }

    #[test]
    fn case_insensitive_folds_non_ascii_single_scalar_mappings() {
        let compiled = re_with("é", RegexOptions { case_insensitive: true, ..opts() });
        assert!(compiled.is_match("É", &TextLimits::DEFAULT).expect("budget"));
        // Kelvin sign folds onto plain `k`.
        let compiled = re_with("k", RegexOptions { case_insensitive: true, ..opts() });
        assert!(compiled.is_match("\u{212A}", &TextLimits::DEFAULT).expect("budget"));
    }

    #[test]
    fn case_sensitivity_is_the_default() {
        assert!(!matches("hello", "HELLO"));
        assert!(!matches("[a-f]", "B"));
    }

    // ----------------------------------------------------------------- unicode

    #[test]
    fn spans_land_on_char_boundaries_for_multibyte_text() {
        let subject = "naïve café";
        let found = re("caf.").find_first(subject, &TextLimits::DEFAULT).expect("b").expect("m");
        assert_eq!(found.text(subject), Some("café"));
        assert!(subject.is_char_boundary(found.span.start));
        assert!(subject.is_char_boundary(found.span.end));
    }

    #[test]
    fn dot_consumes_a_whole_codepoint_not_a_byte() {
        // Four-byte emoji, one `.`.
        assert_eq!(first(".", "😀ab"), Some((0, 4)));
        assert_eq!(all("^.", "😀"), vec![(0, 4)]);
        // Three codepoints, three matches, spans on boundaries.
        assert_eq!(all(".", "é😀x"), vec![(0, 2), (2, 6), (6, 7)]);
    }

    #[test]
    fn combining_marks_are_separate_codepoints() {
        // Decomposed "e" + combining acute: `.` takes only the base letter.
        let subject = "e\u{301}f";
        assert_eq!(first(".", subject), Some((0, 1)));
        assert_eq!(first("e.", subject), Some((0, 3)));
        // The composed form is a single codepoint and does not equal the pair.
        assert!(!matches("é", subject));
        assert_eq!(all(".", subject), vec![(0, 1), (1, 3), (3, 4)]);
    }

    #[test]
    fn emoji_survive_classes_and_quantifiers() {
        assert_eq!(first_text("[😀🎉]+", "ab😀🎉cd"), Some("😀🎉"));
        assert_eq!(first_text(r"\w+", "😀abc😀"), Some("abc"));
        assert!(matches("^😀{2}$", "😀😀"));
    }

    #[test]
    fn non_ascii_is_not_a_word_character_by_the_ascii_rule() {
        // Documented consequence of pinning `\w` and `\b` to ASCII.
        assert!(matches(r"caf\b", "café"));
        assert!(!matches(r"\w", "é"));
    }

    // ----------------------------------------------------------------- find_all

    #[test]
    fn find_all_is_non_overlapping_and_left_to_right() {
        assert_eq!(all("aa", "aaaa"), vec![(0, 2), (2, 4)]);
        assert_eq!(all("aba", "ababa"), vec![(0, 3)]);
        assert_eq!(all(r"\d+", "a1bb22ccc333"), vec![(1, 2), (4, 6), (9, 12)]);
    }

    #[test]
    fn empty_matches_advance_by_one_codepoint() {
        // The test the loop guard exists for.
        assert_eq!(all("a*", "bbb"), vec![(0, 0), (1, 1), (2, 2), (3, 3)]);
        assert_eq!(all("a*", "a"), vec![(0, 1), (1, 1)]);
        // One codepoint, not one byte: the cursor never lands mid-character.
        assert_eq!(all("x*", "é😀"), vec![(0, 0), (2, 2), (6, 6)]);
    }

    #[test]
    fn find_all_reports_the_match_cap() {
        let limits = TextLimits { max_matches: 3, ..TextLimits::DEFAULT };
        let scan = re("a").find_all("aaaaaa", &limits).expect("scan");
        assert_eq!(scan.len(), 3);
        assert_eq!(scan.termination, MatchTermination::MatchCapReached);
        assert!(!scan.is_complete());
    }

    #[test]
    fn a_zero_match_cap_yields_nothing_and_says_so() {
        let limits = TextLimits { max_matches: 0, ..TextLimits::DEFAULT };
        let scan = re("a").find_all("aaa", &limits).expect("scan");
        assert!(scan.is_empty());
        assert_eq!(scan.termination, MatchTermination::MatchCapReached);
    }

    #[test]
    fn find_all_counts_steps_honestly() {
        let scan = re("a").find_all("aaa", &TextLimits::DEFAULT).expect("scan");
        assert_eq!(scan.len(), 3);
        assert!(scan.steps > 0, "a scan that found matches cannot have taken zero steps");
        assert!(scan.steps <= TextLimits::DEFAULT.regex_step_budget(3));
    }

    #[test]
    fn anchored_matches_only_at_the_search_origin() {
        let compiled = re_with("ab", RegexOptions { anchored: true, ..opts() });
        assert!(compiled.is_match("abab", &TextLimits::DEFAULT).expect("budget"));
        assert!(!compiled.is_match("xabab", &TextLimits::DEFAULT).expect("budget"));
        let scan = compiled.find_all("ababxab", &TextLimits::DEFAULT).expect("scan");
        // Anchored scanning tiles from the origin and stops at the first gap.
        assert_eq!(
            scan.matches.iter().map(|m| (m.span.start, m.span.end)).collect::<Vec<_>>(),
            vec![(0, 2), (2, 4)]
        );
    }

    // -------------------------------------------------------------- boundaries

    #[test]
    fn match_at_the_very_start_and_very_end() {
        assert_eq!(first("a", "a"), Some((0, 1)));
        assert_eq!(first("c$", "abc"), Some((2, 3)));
        assert_eq!(first("$", "abc"), Some((3, 3)));
        assert_eq!(all("$", "abc"), vec![(3, 3)]);
    }

    #[test]
    fn off_by_one_around_counted_repetition() {
        assert!(matches("^a{2,3}$", "aa"));
        assert!(matches("^a{2,3}$", "aaa"));
        assert!(!matches("^a{2,3}$", "a"));
        assert!(!matches("^a{2,3}$", "aaaa"));
    }

    #[test]
    fn nested_quantifier_via_group_terminates_on_empty_body() {
        // `(a*)*` can loop through an empty body forever without the visited
        // set; it must simply match the empty string here.
        assert_eq!(first("(a*)*b", "b"), Some((0, 1)));
        assert_eq!(first("(a*)*", "aaa"), Some((0, 3)));
        assert_eq!(first("(){0,4}", "x"), Some((0, 0)));
    }

    // ------------------------------------------------------------- refusals

    #[test]
    fn lookaround_is_refused_by_name() {
        for pattern in ["a(?=b)", "a(?!b)", "(?<=a)b", "(?<!a)b"] {
            let err = compile_err(pattern);
            assert_eq!(err.code, TextErrorCode::MalformedPattern, "{pattern}");
            assert!(
                err.detail.contains("look"),
                "refusal for {pattern} should name the construct: {}",
                err.detail
            );
        }
    }

    #[test]
    fn backreferences_and_named_groups_are_refused() {
        for pattern in [r"(a)\1", r"(a)\k<x>", "(?<name>a)", "(?P<name>a)"] {
            assert_eq!(compile_err(pattern).code, TextErrorCode::MalformedPattern, "{pattern}");
        }
    }

    #[test]
    fn inline_flags_atomic_groups_and_comments_are_refused() {
        for pattern in ["(?i)abc", "(?m:a)", "(?>a)", "(?#note)a"] {
            assert_eq!(compile_err(pattern).code, TextErrorCode::MalformedPattern, "{pattern}");
        }
    }

    #[test]
    fn possessive_quantifiers_are_refused() {
        for pattern in ["a*+", "a++", "a?+", "a{2}+"] {
            let err = compile_err(pattern);
            assert_eq!(err.code, TextErrorCode::MalformedPattern, "{pattern}");
            assert!(err.detail.contains("possessive"), "{}", err.detail);
        }
    }

    #[test]
    fn unicode_property_classes_are_refused() {
        assert_eq!(compile_err(r"\p{L}").code, TextErrorCode::MalformedPattern);
        assert_eq!(compile_err(r"\P{L}").code, TextErrorCode::MalformedPattern);
        assert_eq!(compile_err(r"[\p{L}]").code, TextErrorCode::MalformedPattern);
    }

    #[test]
    fn structural_syntax_errors_are_refused() {
        for pattern in ["(a", "a)", "[a-z", "a\\", "[z-a]", "*a", "a**", "a{3,2}", "(?", "[\\"] {
            assert_eq!(compile_err(pattern).code, TextErrorCode::MalformedPattern, "{pattern}");
        }
    }

    #[test]
    fn refusals_point_at_the_offending_offset() {
        let err = compile_err("abc(?=d)");
        assert_eq!(err.offset, Some(3));
        let err = compile_err("ab)");
        assert_eq!(err.offset, Some(2));
    }

    #[test]
    fn unsupported_escapes_are_refused_rather_than_guessed() {
        for pattern in [r"\q", r"\A", r"\z", r"\Q", r"\x41"] {
            assert_eq!(compile_err(pattern).code, TextErrorCode::MalformedPattern, "{pattern}");
        }
        // ASCII punctuation escapes stay legal, including redundant ones.
        assert!(matches(r"\.", "."));
        assert!(matches(r"\/", "/"));
        assert!(matches(r"a\-b", "a-b"));
    }

    #[test]
    fn zero_width_assertions_are_refused_inside_classes() {
        assert_eq!(compile_err(r"[\b]").code, TextErrorCode::MalformedPattern);
        assert_eq!(compile_err(r"[\B]").code, TextErrorCode::MalformedPattern);
        assert_eq!(compile_err(r"[a-\d]").code, TextErrorCode::MalformedPattern);
    }

    // ---------------------------------------------------------------- limits

    #[test]
    fn oversized_patterns_are_refused_before_parsing() {
        let pattern = "a".repeat(TextLimits::TINY.max_pattern_bytes + 1);
        let err = compile_regex(&pattern, &opts(), &TextLimits::TINY).expect_err("too long");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn too_many_capture_groups_is_a_limit_not_a_syntax_error() {
        let ok = "(a)".repeat(MAX_GROUPS);
        assert!(compile_regex(&ok, &opts(), &TextLimits::DEFAULT).is_ok());
        let too_many = "(a)".repeat(MAX_GROUPS + 1);
        let err = compile_regex(&too_many, &opts(), &TextLimits::DEFAULT).expect_err("cap");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn repetition_counts_are_capped() {
        assert!(compile_regex("a{1024}", &opts(), &TextLimits::DEFAULT).is_ok());
        let err = compile_regex("a{1025}", &opts(), &TextLimits::DEFAULT).expect_err("cap");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
        // Saturating digit parsing keeps an absurd count from aliasing down to
        // a legal one.
        let err =
            compile_regex("a{99999999999999}", &opts(), &TextLimits::DEFAULT).expect_err("cap");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
        let err =
            compile_regex("a{2,99999999999}", &opts(), &TextLimits::DEFAULT).expect_err("cap");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn program_size_is_capped() {
        let pattern = format!("(?:{}){{1024}}", "a".repeat(20));
        let err = compile_regex(&pattern, &opts(), &TextLimits::DEFAULT).expect_err("nfa cap");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
        assert!(err.detail.contains("NFA states"), "{}", err.detail);
    }

    #[test]
    fn oversized_subjects_are_refused() {
        let limits = TextLimits { max_document_bytes: 8, ..TextLimits::DEFAULT };
        let err = re("a").is_match("aaaaaaaaaaaa", &limits).expect_err("document cap");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
        let err = re("a").find_all("aaaaaaaaaaaa", &limits).expect_err("document cap");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn step_budget_exhaustion_is_an_error_for_single_match_calls() {
        let subject = "ab".repeat(300);
        let compiled = re("(?:a|b)*c");
        let err = compiled.is_match(&subject, &TextLimits::TINY).expect_err("budget");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
        let err = compiled.find_first(&subject, &TextLimits::TINY).expect_err("budget");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn step_budget_exhaustion_is_a_termination_for_find_all() {
        let subject = "ab".repeat(300);
        let scan = re("(?:a|b)*c").find_all(&subject, &TextLimits::TINY).expect("scan runs");
        assert_eq!(scan.termination, MatchTermination::StepBudgetReached);
        assert!(!scan.is_complete());
        assert!(scan.steps <= TextLimits::TINY.regex_step_budget(subject.len()));
    }

    #[test]
    fn a_partial_scan_still_returns_what_it_found() {
        // Match cap raised out of the way so the budget is the thing that bites.
        let limits = TextLimits { max_matches: 10_000, ..TextLimits::TINY };
        let subject = format!("{}{}", "x".repeat(40), "y".repeat(400));
        let scan = re("(?:x|y)*z").find_all(&subject, &limits).expect("scan runs");
        assert_eq!(scan.termination, MatchTermination::StepBudgetReached);
        assert!(scan.steps <= limits.regex_step_budget(subject.len()));

        // And the matches found before exhaustion are kept, not discarded.
        let scan = re("x").find_all(&subject, &limits).expect("scan runs");
        assert!(!scan.matches.is_empty());
        assert_eq!(scan.matches[0].span, ByteSpan::new(0, 1));
    }

    // ----------------------------------------------------------- adversarial

    #[test]
    fn catastrophic_backtracking_pattern_stays_bounded() {
        // The module's reason for existing. A backtracking engine explores an
        // exponential number of paths here; this one answers "no" in 274 steps
        // against a budget of 1984 -- roughly nine state visits per position,
        // which is just the size of the compiled program.
        let subject = "a".repeat(30);
        let compiled = re("(a+)+b");
        let budget = TextLimits::DEFAULT.regex_step_budget(subject.len());
        let scan = compiled.find_all(&subject, &TextLimits::DEFAULT).expect("scan");
        assert!(scan.is_empty(), "there is no `b`, so nothing can match");
        assert_eq!(scan.termination, MatchTermination::Exhausted);
        assert!(
            scan.steps < budget,
            "step count {} must stay under the budget of {budget}",
            scan.steps
        );
        assert!(
            scan.steps < 20 * subject.len(),
            "step count {} should be linear in the subject, not exponential",
            scan.steps
        );
        assert!(!compiled.is_match(&subject, &TextLimits::DEFAULT).expect("budget"));
    }

    #[test]
    fn other_classic_blowup_patterns_stay_bounded() {
        for (pattern, subject) in [
            ("(x+x+)+y", "x".repeat(28)),
            ("(a|a)*b", "a".repeat(28)),
            ("(?:a*)*b", "a".repeat(28)),
            ("(a|ab)*c", "ab".repeat(14)),
        ] {
            let compiled = re(pattern);
            let budget = TextLimits::DEFAULT.regex_step_budget(subject.len());
            let scan = compiled.find_all(&subject, &TextLimits::DEFAULT).expect("scan");
            assert_eq!(
                scan.termination,
                MatchTermination::Exhausted,
                "{pattern} should finish inside the budget"
            );
            assert!(scan.steps < budget, "{pattern} took {} steps", scan.steps);
        }
    }

    #[test]
    fn deeply_nested_groups_do_not_recurse_into_the_native_stack() {
        // Parsing, lowering and dropping are all iterative; 400 levels of
        // nesting is a heap cost, not a stack overflow.
        let depth = 400;
        let pattern = format!("{}a{}", "(?:".repeat(depth), ")".repeat(depth));
        let compiled = re(&pattern);
        assert!(compiled.is_match("a", &TextLimits::DEFAULT).expect("budget"));
    }

    #[test]
    fn a_wide_alternation_compiles_and_runs() {
        let pattern = (0..8).map(|i| format!("w{i}")).collect::<Vec<_>>().join("|");
        let compiled = re(&pattern);
        assert_eq!(first_text(&pattern, "xx w7 yy"), Some("w7"));
        assert!(!compiled.is_match("nothing", &TextLimits::DEFAULT).expect("budget"));
    }

    #[test]
    fn a_program_larger_than_the_per_byte_allowance_exhausts_the_budget() {
        // The documented consequence of the budget being per input byte rather
        // than per state: a 200-way alternation costs 200 state visits at every
        // position, so it cannot fit in 64 steps per byte at any subject length.
        // Zero-padded so no alternative is a prefix of another; leftmost-first
        // would otherwise pick `w1` out of `w199`, which is correct but would
        // make this test about something else.
        let pattern = (0..200).map(|i| format!("w{i:03}")).collect::<Vec<_>>().join("|");
        let compiled = re(&pattern);
        let err = compiled.is_match("xx w199 yy", &TextLimits::DEFAULT).expect_err("budget");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
        assert!(err.detail.contains("maxRegexStepsPerByte"), "{}", err.detail);

        // Raising the allowance deliberately is the supported way through.
        let generous = TextLimits { max_regex_steps_per_byte: 4096, ..TextLimits::DEFAULT };
        let found = compiled.find_first("xx w199 yy", &generous).expect("budget").expect("match");
        assert_eq!(found.text("xx w199 yy"), Some("w199"));
    }

    #[test]
    fn a_long_subject_scans_in_one_linear_pass() {
        // 20 000 codepoints under the default envelope: proof the linear path
        // is usable at real file sizes, not just in toy cases.
        let subject = format!("{}needle{}", "haystack ".repeat(2000), " tail");
        let scan = re(r"\bneedle\b").find_all(&subject, &TextLimits::DEFAULT).expect("scan");
        assert_eq!(scan.len(), 1);
        assert!(scan.is_complete());
        assert!(scan.steps < TextLimits::DEFAULT.regex_step_budget(subject.len()));
    }

    #[test]
    fn leftmost_first_prefers_the_earlier_alternative_even_when_shorter() {
        // Perl-style preference order, not longest-match: `w1` is written first
        // and wins the position, so `w199` never gets the chance.
        assert_eq!(first_text("w1|w199", "xx w199"), Some("w1"));
        assert_eq!(first_text("w199|w1", "xx w199"), Some("w199"));
    }

    #[test]
    fn every_match_in_a_scan_carries_its_own_captures() {
        let subject = "a1 b2 c3";
        let scan = re(r"([a-z])(\d)").find_all(subject, &TextLimits::DEFAULT).expect("scan");
        assert_eq!(scan.len(), 3);
        let pairs: Vec<(&str, &str)> = scan
            .matches
            .iter()
            .map(|m| (m.group(1, subject).expect("g1"), m.group(2, subject).expect("g2")))
            .collect();
        assert_eq!(pairs, vec![("a", "1"), ("b", "2"), ("c", "3")]);
        for m in &scan.matches {
            assert_eq!(m.groups.len(), 3, "one slot for the whole match plus one per group");
        }
    }

    #[test]
    fn a_counted_group_reports_its_last_iteration() {
        let found =
            re("(a){2,3}").find_first("aaa", &TextLimits::DEFAULT).expect("budget").expect("match");
        assert_eq!(found.span, ByteSpan::new(0, 3));
        assert_eq!(found.groups[1], Some(ByteSpan::new(2, 3)));
    }

    #[test]
    fn group_lookup_past_the_end_is_none_not_a_panic() {
        let subject = "ab";
        let found = re("(a)b").find_first(subject, &TextLimits::DEFAULT).expect("b").expect("m");
        assert_eq!(found.group(1, subject), Some("a"));
        assert_eq!(found.group(9, subject), None);
    }

    #[test]
    fn anchors_compose_with_alternation_and_quantifiers() {
        assert!(matches("^(?:ab|cd)$", "cd"));
        assert!(!matches("^(?:ab|cd)$", "abcd"));
        assert_eq!(first_text("^a*", "aab"), Some("aa"));
        assert_eq!(first_text("a*$", "baa"), Some("aa"));
    }

    #[test]
    fn anchored_scanning_of_an_empty_match_terminates() {
        let compiled = re_with("a*", RegexOptions { anchored: true, ..opts() });
        let scan = compiled.find_all("bb", &TextLimits::DEFAULT).expect("scan");
        assert_eq!(
            scan.matches.iter().map(|m| (m.span.start, m.span.end)).collect::<Vec<_>>(),
            vec![(0, 0), (1, 1), (2, 2)]
        );
        assert!(scan.is_complete());
    }

    #[test]
    fn an_exhausted_scan_reports_the_full_budget_as_spent() {
        let subject = "ab".repeat(300);
        let limits = TextLimits { max_matches: 10_000, ..TextLimits::TINY };
        let scan = re("(?:a|b)*c").find_all(&subject, &limits).expect("scan runs");
        assert_eq!(scan.termination, MatchTermination::StepBudgetReached);
        assert_eq!(scan.steps, limits.regex_step_budget(subject.len()));
    }

    #[test]
    fn word_characters_include_digits_and_underscore() {
        assert_eq!(first(r"\b\w+\b", " _a1 "), Some((1, 4)));
        assert!(matches(r"\b_\b", " _ "));
        assert_eq!(first(r"\bfoo\b", "foo_bar"), None);
    }

    #[test]
    fn class_ranges_work_over_non_ascii_codepoints() {
        assert_eq!(first_text("[α-ω]+", "abcαβγdef"), Some("αβγ"));
        assert!(!matches("[α-ω]", "Α"));
        assert_eq!(first_text("[^α-ω]+", "αβxy"), Some("xy"));
    }

    // ------------------------------------------------------------- accessors

    #[test]
    fn accessors_report_what_was_compiled() {
        let compiled = re(r"(\d+)-(\d+)");
        assert_eq!(compiled.pattern(), r"(\d+)-(\d+)");
        assert_eq!(compiled.group_count(), 2);
        assert_eq!(re("plain").group_count(), 0);
    }

    #[test]
    fn options_round_trip_as_camel_case_json() {
        let options = RegexOptions {
            case_insensitive: true,
            multi_line: false,
            dot_matches_newline: true,
            anchored: false,
        };
        let json = serde_json::to_string(&options).expect("serialize");
        assert!(json.contains("caseInsensitive"), "{json}");
        assert!(json.contains("dotMatchesNewline"), "{json}");
        let back: RegexOptions = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, options);
        // Missing fields fall back to the all-false default.
        let sparse: RegexOptions = serde_json::from_str("{\"multiLine\":true}").expect("sparse");
        assert!(sparse.multi_line);
        assert!(!sparse.case_insensitive);
    }

    #[test]
    fn default_options_are_all_false() {
        let options = RegexOptions::default();
        assert!(!options.case_insensitive);
        assert!(!options.multi_line);
        assert!(!options.dot_matches_newline);
        assert!(!options.anchored);
    }

    // -------------------------------------------------------- internal layers

    #[test]
    fn parser_builds_the_expected_shape() {
        let ast = parse("ab|c").expect("parses");
        assert!(matches!(ast.nodes[ast.root], Node::Alternate(_)));
        let ast = parse("(a)(b)").expect("parses");
        assert_eq!(ast.group_count, 2);
        let ast = parse("").expect("parses");
        assert!(matches!(ast.nodes[ast.root], Node::Empty));
    }

    #[test]
    fn compiler_emits_a_terminated_program() {
        let ast = parse("a+").expect("parses");
        let prog = compile(&ast, &opts()).expect("compiles");
        assert_eq!(prog.insts.first(), Some(&Inst::Save(0)));
        assert_eq!(prog.insts.last(), Some(&Inst::Match));
        assert_eq!(prog.slots, 2);
        // Every branch target resolved to a real instruction.
        let len = prog.insts.len();
        for inst in &prog.insts {
            match inst {
                Inst::Split(a, b) => assert!(*a < len && *b < len, "{inst:?}"),
                Inst::Jump(t) => assert!(*t < len, "{inst:?}"),
                _ => {}
            }
        }
    }

    #[test]
    fn greedy_and_lazy_compile_to_mirrored_splits() {
        let greedy = compile(&parse("a*").expect("p"), &opts()).expect("c");
        let lazy = compile(&parse("a*?").expect("p"), &opts()).expect("c");
        let pick = |prog: &Program| {
            prog.insts.iter().find_map(|i| match i {
                Inst::Split(a, b) => Some((*a, *b)),
                _ => None,
            })
        };
        let (ga, gb) = pick(&greedy).expect("greedy split");
        let (la, lb) = pick(&lazy).expect("lazy split");
        assert_eq!((ga, gb), (lb, la), "lazy is the greedy split with its arms swapped");
    }

    #[test]
    fn complement_covers_the_scalar_space_without_surrogates() {
        let inverted = complement(&digit_ranges());
        assert!(ranges_contain(&inverted, 'a'));
        assert!(!ranges_contain(&inverted, '5'));
        assert!(ranges_contain(&inverted, '\u{10FFFF}'));
        assert!(ranges_contain(&inverted, '\u{D7FF}'));
        assert!(ranges_contain(&inverted, '\u{E000}'));
        // Nothing in the output straddles the surrogate hole.
        for (lo, hi) in inverted {
            let (lo, hi) = (lo as u32, hi as u32);
            assert!(hi < SURROGATE_LO || lo > SURROGATE_HI, "range {lo:#x}..={hi:#x}");
        }
    }

    #[test]
    fn simple_case_mapping_leaves_multi_scalar_expansions_alone() {
        assert_eq!(simple_lower('É'), 'é');
        assert_eq!(simple_upper('é'), 'É');
        // `ß` uppercases to two scalars, so it is left as itself.
        assert_eq!(simple_upper('ß'), 'ß');
        assert!(chars_equal_fold('K', 'k'));
        assert!(!chars_equal_fold('a', 'b'));
    }
}

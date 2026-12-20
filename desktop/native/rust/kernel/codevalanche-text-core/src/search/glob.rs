//! Path globbing compiled to a finite-state program with no backtracking.
//!
//! The naive glob matcher is a recursive `*`-then-retry function, and it is
//! quadratic-to-exponential on patterns as ordinary as `a*a*a*a*a*b`. A
//! workspace agent choosing an ignore pattern, or a user typing one into a
//! search box, must not be able to hang the host. So the pattern is compiled
//! once into a small nondeterministic program and matched by simulating every
//! reachable state at once: one pass over the path, at most `program_length`
//! live states per character, no state visited twice per character. The cost is
//! `O(path_chars * program_length)` and nothing about the pattern's shape can
//! change that.
//!
//! ## Syntax
//!
//! | Form | Meaning |
//! |------|---------|
//! | `?` | exactly one character, never the separator |
//! | `*` | zero or more characters, never the separator |
//! | `**` | zero or more characters including separators; only as a whole segment |
//! | `[abc]`, `[a-z]` | one character from the set, never the separator |
//! | `[!abc]`, `[^abc]` | one character not in the set, and never the separator |
//! | `{a,b}` | alternation, nested at most 8 deep |
//! | `\x` | literal `x` |
//!
//! Anything malformed — an unclosed `[` or `{`, a trailing `\`, a `**` wedged
//! inside a segment — is [`crate::TextErrorCode::MalformedPattern`] with the
//! offending byte offset, never a pattern that silently means something else.

use serde::{Deserialize, Serialize};

use crate::error::{TextError, TextResult};
use crate::limits::TextLimits;

/// How deep `{...}` groups may nest.
///
/// Nesting is where a glob compiler turns exponential if it expands
/// alternations into separate patterns. This one does not expand — it compiles
/// alternation into branches — but the cap stays, because a pattern nested
/// nine deep is a generated pattern, and generated patterns are the ones that
/// arrive hostile.
const MAX_BRACE_DEPTH: usize = 8;

/// Sentinel for a program slot that has not been wired yet. Any survivor after
/// compilation is a compiler bug, and the compiler refuses rather than letting
/// it become a panic at match time.
const UNSET: usize = usize::MAX;

/// Characters that already mean something in a pattern and therefore cannot
/// double as the path separator.
const RESERVED_SEPARATORS: [char; 7] = ['*', '?', '[', ']', '{', '}', ','];

/// Compilation and matching policy for a glob.
///
/// The defaults are POSIX-shaped: `/` separates segments and dotfiles stay
/// hidden from wildcards, so `*` in a generated ignore rule cannot silently
/// sweep in `.git` or `.env`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GlobOptions {
    /// Fold `A..=Z` against `a..=z` when comparing. ASCII only, for the same
    /// reason as [`crate::search::MatchCase`]: this crate vendors no Unicode
    /// case tables.
    pub case_insensitive: bool,
    /// Let wildcards consume the leading `.` of a path segment. Off by default:
    /// a wildcard that reaches into dotfiles turns `*` in a cleanup rule into a
    /// rule that deletes `.git`.
    pub allow_leading_dot: bool,
    /// The path separator. Must not be a glob metacharacter. When it is `\`,
    /// escape sequences are disabled — the two roles collide, and a Windows
    /// caller who chose `\` wants separators, not escapes.
    pub separator: char,
}

impl Default for GlobOptions {
    fn default() -> Self {
        Self { case_insensitive: false, allow_leading_dot: false, separator: '/' }
    }
}

/// A compiled glob: the source pattern plus the state program it became.
///
/// Compilation is separated from matching because the interesting callers match
/// one pattern against thousands of paths. Paying the parse once, and being
/// unable to fail at match time, is the whole point of the split.
#[derive(Debug, Clone)]
pub struct Glob {
    pattern: String,
    program: Vec<Node>,
    start: usize,
    options: GlobOptions,
}

impl Glob {
    /// True when the whole path matches the whole pattern. There is no partial
    /// or prefix match: a glob that matched prefixes would make `src/*` match
    /// every file in the tree.
    pub fn is_match(&self, path: &str) -> bool {
        self.run(path).0
    }

    /// The pattern text as it was written, for diagnostics that have to tell a
    /// user which of their rules fired.
    pub fn pattern(&self) -> &str {
        &self.pattern
    }

    /// Matching plus the simulation step count, which is how the tests prove
    /// the matcher is linear on the patterns that make backtrackers explode.
    fn run(&self, path: &str) -> (bool, usize) {
        let size = self.program.len();
        let mut steps = 0usize;
        let mut generation = 0usize;
        let mut current_seen = vec![0usize; size];
        let mut next_seen = vec![0usize; size];
        let mut current: Vec<usize> = Vec::new();
        let mut next: Vec<usize> = Vec::new();
        let mut stack: Vec<usize> = Vec::new();

        generation += 1;
        add_state(
            &self.program,
            self.start,
            generation,
            &mut current_seen,
            &mut current,
            &mut stack,
            &mut steps,
        );

        let mut at_segment_start = true;
        for ch in path.chars() {
            if current.is_empty() {
                break;
            }
            generation += 1;
            next.clear();
            for &state in &current {
                steps += 1;
                if let Some(target) = self.consume(state, ch, at_segment_start) {
                    add_state(
                        &self.program,
                        target,
                        generation,
                        &mut next_seen,
                        &mut next,
                        &mut stack,
                        &mut steps,
                    );
                }
            }
            std::mem::swap(&mut current, &mut next);
            std::mem::swap(&mut current_seen, &mut next_seen);
            at_segment_start = ch == self.options.separator;
        }

        let accepted = current.iter().any(|&s| matches!(self.program[s].kind, Kind::Accept));
        (accepted, steps)
    }

    /// The state reached by feeding `ch` to `state`, or `None` when this state
    /// dies on this character. Loops (`*`, `**`) return themselves.
    fn consume(&self, state: usize, ch: char, at_segment_start: bool) -> Option<usize> {
        let node = &self.program[state];
        match &node.kind {
            Kind::Char(expected) => self.chars_eq(*expected, ch).then_some(node.next),
            Kind::Any => self.wildcard_ok(ch, at_segment_start).then_some(node.next),
            Kind::Class(class) => (self.wildcard_ok(ch, at_segment_start)
                && self.class_hit(class, ch))
            .then_some(node.next),
            Kind::Star => self.wildcard_ok(ch, at_segment_start).then_some(state),
            Kind::GlobStar => self.dot_ok(ch, at_segment_start).then_some(state),
            Kind::Split(_, _) | Kind::Nop | Kind::Accept => None,
        }
    }

    fn chars_eq(&self, expected: char, actual: char) -> bool {
        if self.options.case_insensitive {
            expected.eq_ignore_ascii_case(&actual)
        } else {
            expected == actual
        }
    }

    /// Wildcards stop at segment boundaries. A class is included: `[!x]` that
    /// could match `/` would let a single-segment rule escape its directory.
    fn wildcard_ok(&self, ch: char, at_segment_start: bool) -> bool {
        ch != self.options.separator && self.dot_ok(ch, at_segment_start)
    }

    /// The leading-dot rule: no wildcard consumes the `.` that opens a segment.
    /// A literal `.` in the pattern still matches it, which is the "matched
    /// explicitly" escape hatch POSIX describes.
    fn dot_ok(&self, ch: char, at_segment_start: bool) -> bool {
        self.options.allow_leading_dot || !(at_segment_start && ch == '.')
    }

    fn class_hit(&self, class: &Class, ch: char) -> bool {
        let mut hit = class.ranges.iter().any(|&(lo, hi)| (lo..=hi).contains(&ch));
        if !hit && self.options.case_insensitive {
            let swapped = swap_ascii_case(ch);
            if swapped != ch {
                hit = class.ranges.iter().any(|&(lo, hi)| (lo..=hi).contains(&swapped));
            }
        }
        hit != class.negated
    }
}

/// Compiles `pattern` under `options`, refusing anything malformed or oversized.
///
/// The pattern length is checked against [`TextLimits::max_pattern_bytes`]
/// before a single character is parsed, because every bound below it — program
/// size, brace depth, class count — is derived from the pattern and only stays
/// bounded if the pattern does.
pub fn compile_glob(pattern: &str, options: &GlobOptions, limits: &TextLimits) -> TextResult<Glob> {
    limits.check_pattern(pattern.len())?;
    if RESERVED_SEPARATORS.contains(&options.separator) {
        return Err(TextError::malformed_pattern(format!(
            "separator '{}' is a glob metacharacter and cannot also separate segments",
            options.separator
        )));
    }
    let mut compiler = Compiler {
        chars: pattern.char_indices().collect(),
        program: Vec::new(),
        frames: Vec::new(),
        options: *options,
        escapes: options.separator != '\\',
    };
    let start = compiler.parse()?;
    Ok(Glob { pattern: pattern.to_string(), program: compiler.program, start, options: *options })
}

/// One-shot match with default options and default limits.
///
/// Returns a `Result` rather than a `bool` because a malformed pattern is not
/// "no match": silently answering `false` for `src/[unclosed` would hide the
/// typo and quietly stop ignoring a directory the user meant to ignore.
pub fn glob_match(pattern: &str, path: &str) -> TextResult<bool> {
    let glob = compile_glob(pattern, &GlobOptions::default(), &TextLimits::DEFAULT)?;
    Ok(glob.is_match(path))
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

/// A bracket expression, stored as ranges so a single character and a span cost
/// the same to test.
#[derive(Debug, Clone)]
struct Class {
    negated: bool,
    ranges: Vec<(char, char)>,
}

#[derive(Debug, Clone)]
enum Kind {
    /// A literal character, compared under the case policy.
    Char(char),
    /// `?`
    Any,
    /// `*`, a self-loop over non-separator characters.
    Star,
    /// `**`, a self-loop that may also cross separators.
    GlobStar,
    /// `[...]`
    Class(Class),
    /// Epsilon fan-out to two states; how `{a,b}` and the optional separator of
    /// `/**/` are expressed without ever backtracking.
    Split(usize, usize),
    /// Epsilon pass-through. Every sequence starts with one so that appending,
    /// closing an empty alternative, and patching are all one code path.
    Nop,
    /// End of pattern.
    Accept,
}

#[derive(Debug, Clone)]
struct Node {
    kind: Kind,
    next: usize,
}

/// A program slot waiting to learn what comes after it.
#[derive(Debug, Clone, Copy)]
enum Slot {
    Next(usize),
    SplitB(usize),
}

/// A compiled piece of pattern: where to enter it, and every exit that still
/// needs wiring to whatever follows.
struct Frag {
    entry: usize,
    dangling: Vec<Slot>,
}

/// One `{...}` level (or the whole pattern, for the root frame).
struct Frame {
    alts: Vec<Frag>,
    current: Frag,
    open_at: usize,
}

fn patch(program: &mut [Node], slot: Slot, target: usize) {
    match slot {
        Slot::Next(index) => program[index].next = target,
        Slot::SplitB(index) => {
            if let Kind::Split(_, second) = &mut program[index].kind {
                *second = target;
            }
        }
    }
}

/// Pushes `state` and everything reachable from it by epsilon transitions into
/// the active set, marking as it goes so a state is expanded at most once per
/// character. The explicit stack is not a style choice: pattern depth is
/// attacker-controlled and a recursive closure would blow the host stack.
fn add_state(
    program: &[Node],
    state: usize,
    generation: usize,
    seen: &mut [usize],
    list: &mut Vec<usize>,
    stack: &mut Vec<usize>,
    steps: &mut usize,
) {
    stack.clear();
    stack.push(state);
    while let Some(index) = stack.pop() {
        *steps += 1;
        if seen[index] == generation {
            continue;
        }
        seen[index] = generation;
        match program[index].kind {
            Kind::Split(first, second) => {
                stack.push(first);
                stack.push(second);
            }
            Kind::Nop => stack.push(program[index].next),
            Kind::Star | Kind::GlobStar => {
                // Consuming state *and* epsilon: the loop may also match empty.
                list.push(index);
                stack.push(program[index].next);
            }
            _ => list.push(index),
        }
    }
}

fn swap_ascii_case(ch: char) -> char {
    if ch.is_ascii_uppercase() {
        ch.to_ascii_lowercase()
    } else if ch.is_ascii_lowercase() {
        ch.to_ascii_uppercase()
    } else {
        ch
    }
}

// ---------------------------------------------------------------------------
// Compiler
// ---------------------------------------------------------------------------

struct Compiler {
    chars: Vec<(usize, char)>,
    program: Vec<Node>,
    frames: Vec<Frame>,
    options: GlobOptions,
    escapes: bool,
}

impl Compiler {
    fn emit(&mut self, kind: Kind) -> usize {
        self.program.push(Node { kind, next: UNSET });
        self.program.len() - 1
    }

    fn new_sequence(&mut self) -> Frag {
        let index = self.emit(Kind::Nop);
        Frag { entry: index, dangling: vec![Slot::Next(index)] }
    }

    /// Wires `frag` onto the end of the frame under construction.
    fn append(&mut self, frag: Frag) {
        let pending = {
            let frame = self.frames.last_mut().expect("the root frame is never popped early");
            std::mem::replace(&mut frame.current.dangling, frag.dangling)
        };
        for slot in pending {
            patch(&mut self.program, slot, frag.entry);
        }
    }

    fn push_simple(&mut self, kind: Kind) {
        let index = self.emit(kind);
        self.append(Frag { entry: index, dangling: vec![Slot::Next(index)] });
    }

    /// Compiles `**` that is followed by a separator.
    ///
    /// `a/**/b` has to match `a/b`, so the trailing separator must be skippable
    /// — but only when the `**` matched nothing at all. Expressing that as a
    /// `Split` around the pair, rather than as a "zero characters consumed"
    /// test at match time, is what keeps `a/**/b` from matching `a/xyb`.
    fn push_globstar_segment(&mut self) {
        let star = self.emit(Kind::GlobStar);
        let separator = self.emit(Kind::Char(self.options.separator));
        self.program[star].next = separator;
        let split = self.emit(Kind::Split(star, UNSET));
        self.append(Frag {
            entry: split,
            dangling: vec![Slot::Next(separator), Slot::SplitB(split)],
        });
    }

    /// Folds a brace group's alternatives into one fragment: a chain of splits
    /// entering each branch, and every branch's exits merged.
    fn combine(&mut self, mut alts: Vec<Frag>) -> Frag {
        let mut dangling = Vec::new();
        for alt in &mut alts {
            dangling.append(&mut alt.dangling);
        }
        let mut entry = alts.last().expect("a group always has one alternative").entry;
        for alt in alts.iter().rev().skip(1) {
            entry = self.emit(Kind::Split(alt.entry, entry));
        }
        Frag { entry, dangling }
    }

    fn parse(&mut self) -> TextResult<usize> {
        let root = self.new_sequence();
        self.frames.push(Frame { alts: Vec::new(), current: root, open_at: 0 });

        let separator = self.options.separator;
        let mut index = 0usize;
        // `**` is only legal as a whole segment, which means the character
        // before it must be a separator or the start of the pattern.
        let mut at_boundary = true;

        while index < self.chars.len() {
            let (offset, ch) = self.chars[index];
            match ch {
                '\\' if self.escapes => {
                    let Some(&(_, escaped)) = self.chars.get(index + 1) else {
                        return Err(TextError::malformed_pattern(
                            "pattern ends with a lone '\\'; write '\\\\' for a literal backslash",
                        )
                        .at_offset(offset));
                    };
                    self.push_simple(Kind::Char(escaped));
                    at_boundary = false;
                    index += 2;
                }
                '*' if matches!(self.chars.get(index + 1), Some(&(_, '*'))) => {
                    if !at_boundary {
                        return Err(TextError::malformed_pattern(
                            "'**' must occupy a whole path segment; it is preceded by other pattern text",
                        )
                        .at_offset(offset));
                    }
                    match self.chars.get(index + 2) {
                        None => {
                            self.push_simple(Kind::GlobStar);
                            at_boundary = false;
                            index += 2;
                        }
                        Some(&(_, next)) if next == separator => {
                            self.push_globstar_segment();
                            at_boundary = true;
                            index += 3;
                        }
                        Some(&(next_offset, _)) => {
                            return Err(TextError::malformed_pattern(
                                "'**' must be followed by a separator or the end of the pattern",
                            )
                            .at_offset(next_offset));
                        }
                    }
                }
                '*' => {
                    self.push_simple(Kind::Star);
                    at_boundary = false;
                    index += 1;
                }
                '?' => {
                    self.push_simple(Kind::Any);
                    at_boundary = false;
                    index += 1;
                }
                '[' => {
                    let (class, resume) = self.parse_class(index)?;
                    self.push_simple(Kind::Class(class));
                    at_boundary = false;
                    index = resume;
                }
                '{' => {
                    if self.frames.len() > MAX_BRACE_DEPTH {
                        return Err(TextError::limit_exceeded(format!(
                            "'{{' nested deeper than {MAX_BRACE_DEPTH}"
                        ))
                        .at_offset(offset));
                    }
                    let sequence = self.new_sequence();
                    self.frames.push(Frame {
                        alts: Vec::new(),
                        current: sequence,
                        open_at: offset,
                    });
                    at_boundary = false;
                    index += 1;
                }
                ',' if self.frames.len() > 1 => {
                    let sequence = self.new_sequence();
                    let frame = self.frames.last_mut().expect("checked by the guard");
                    let finished = std::mem::replace(&mut frame.current, sequence);
                    frame.alts.push(finished);
                    at_boundary = false;
                    index += 1;
                }
                '}' if self.frames.len() > 1 => {
                    let Frame { mut alts, current, .. } =
                        self.frames.pop().expect("checked by the guard");
                    alts.push(current);
                    let frag = self.combine(alts);
                    self.append(frag);
                    at_boundary = false;
                    index += 1;
                }
                other => {
                    self.push_simple(Kind::Char(other));
                    at_boundary = other == separator;
                    index += 1;
                }
            }
        }

        if self.frames.len() > 1 {
            let open_at = self.frames.last().expect("checked").open_at;
            return Err(
                TextError::malformed_pattern("unclosed '{' in glob pattern").at_offset(open_at)
            );
        }

        let accept = self.emit(Kind::Accept);
        let root = self.frames.pop().expect("the root frame");
        let entry = root.current.entry;
        for slot in root.current.dangling {
            patch(&mut self.program, slot, accept);
        }

        for (position, node) in self.program.iter().enumerate() {
            let wired = match node.kind {
                Kind::Split(first, second) => first != UNSET && second != UNSET,
                Kind::Accept => true,
                _ => node.next != UNSET,
            };
            if !wired {
                return Err(TextError::malformed_pattern(format!(
                    "internal: glob program node {position} left unwired"
                )));
            }
        }
        Ok(entry)
    }

    /// Parses `[...]` starting at the `[`, returning the class and the index
    /// just past the closing `]`.
    ///
    /// A `]` in the first position is a literal member, the POSIX rule, which
    /// is the only way to put `]` in a class without an escape.
    fn parse_class(&self, open_index: usize) -> TextResult<(Class, usize)> {
        let open_offset = self.chars[open_index].0;
        let unclosed =
            || TextError::malformed_pattern("unclosed '[' in glob pattern").at_offset(open_offset);
        let mut index = open_index + 1;
        let mut negated = false;
        if let Some(&(_, ch)) = self.chars.get(index) {
            if ch == '!' || ch == '^' {
                negated = true;
                index += 1;
            }
        }
        let mut ranges: Vec<(char, char)> = Vec::new();
        let mut first = true;
        loop {
            let Some(&(offset, ch)) = self.chars.get(index) else {
                return Err(unclosed());
            };
            if ch == ']' && !first {
                index += 1;
                break;
            }
            first = false;
            let (low, after_low) = self.class_member(index, open_offset)?;
            let is_range = matches!(self.chars.get(after_low), Some(&(_, '-')))
                && !matches!(self.chars.get(after_low + 1), None | Some(&(_, ']')));
            if is_range {
                let (high, after_high) = self.class_member(after_low + 1, open_offset)?;
                if high < low {
                    return Err(TextError::malformed_pattern(format!(
                        "character range '{low}-{high}' runs backwards"
                    ))
                    .at_offset(offset));
                }
                ranges.push((low, high));
                index = after_high;
            } else {
                ranges.push((low, low));
                index = after_low;
            }
        }
        Ok((Class { negated, ranges }, index))
    }

    fn class_member(&self, index: usize, open_offset: usize) -> TextResult<(char, usize)> {
        let Some(&(offset, ch)) = self.chars.get(index) else {
            return Err(
                TextError::malformed_pattern("unclosed '[' in glob pattern").at_offset(open_offset)
            );
        };
        if ch == '\\' && self.escapes {
            let Some(&(_, escaped)) = self.chars.get(index + 1) else {
                return Err(TextError::malformed_pattern(
                    "pattern ends with a lone '\\' inside a character class",
                )
                .at_offset(offset));
            };
            return Ok((escaped, index + 2));
        }
        Ok((ch, index + 1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::TextErrorCode;

    fn glob(pattern: &str) -> Glob {
        compile_glob(pattern, &GlobOptions::default(), &TextLimits::DEFAULT).unwrap()
    }

    fn with(options: GlobOptions, pattern: &str) -> Glob {
        compile_glob(pattern, &options, &TextLimits::DEFAULT).unwrap()
    }

    fn err(pattern: &str) -> TextError {
        compile_glob(pattern, &GlobOptions::default(), &TextLimits::DEFAULT).unwrap_err()
    }

    fn nested(depth: usize) -> String {
        let mut out = String::new();
        for _ in 0..depth {
            out.push_str("{a,");
        }
        out.push('b');
        for _ in 0..depth {
            out.push('}');
        }
        out
    }

    // -- literals and basics --------------------------------------------------

    #[test]
    fn literal_pattern_matches_only_itself() {
        let g = glob("src/main.rs");
        assert!(g.is_match("src/main.rs"));
        assert!(!g.is_match("src/main.rss"));
        assert!(!g.is_match("rc/main.rs"));
        assert!(!g.is_match(""));
        assert_eq!(g.pattern(), "src/main.rs");
    }

    #[test]
    fn empty_pattern_matches_only_the_empty_path() {
        let g = glob("");
        assert!(g.is_match(""));
        assert!(!g.is_match("a"));
    }

    #[test]
    fn star_stays_inside_one_segment() {
        let g = glob("*.rs");
        assert!(g.is_match("main.rs"));
        assert!(g.is_match(".rs"), "the literal '.' in the pattern matches explicitly");
        assert!(!g.is_match("src/main.rs"));
        assert!(!g.is_match("main.rs.bak"));
        assert!(glob("src/*.rs").is_match("src/main.rs"));
        assert!(!glob("src/*.rs").is_match("src/deep/main.rs"));
    }

    #[test]
    fn star_matches_the_empty_run() {
        assert!(glob("a*b").is_match("ab"));
        assert!(glob("*").is_match(""));
        assert!(glob("*").is_match("file"));
        assert!(!glob("*").is_match("dir/file"));
    }

    #[test]
    fn question_matches_exactly_one_non_separator() {
        let g = glob("?.rs");
        assert!(g.is_match("a.rs"));
        assert!(!g.is_match(".rs"));
        assert!(!g.is_match("ab.rs"));
        assert!(!glob("a?b").is_match("a/b"));
    }

    // -- globstar --------------------------------------------------------------

    #[test]
    fn globstar_spans_segments_and_collapses_to_nothing() {
        let g = glob("a/**/b");
        assert!(g.is_match("a/b"), "zero intervening segments");
        assert!(g.is_match("a/x/b"));
        assert!(g.is_match("a/x/y/z/b"));
        assert!(!g.is_match("a/xyb"), "the separator is not optional when ** matched text");
        assert!(!g.is_match("ab"));
        assert!(!g.is_match("a/b/c"));
    }

    #[test]
    fn leading_globstar_matches_at_any_depth_including_none() {
        let g = glob("**/*.rs");
        assert!(g.is_match("main.rs"));
        assert!(g.is_match("src/main.rs"));
        assert!(g.is_match("a/b/c/main.rs"));
        assert!(!g.is_match("main.rb"));
    }

    #[test]
    fn trailing_globstar_requires_the_separator_it_follows() {
        let g = glob("src/**");
        assert!(g.is_match("src/"));
        assert!(g.is_match("src/a"));
        assert!(g.is_match("src/a/b/c"));
        assert!(!g.is_match("src"), "'src/**' is about what is inside src");
    }

    #[test]
    fn bare_globstar_matches_everything_visible() {
        let g = glob("**");
        assert!(g.is_match(""));
        assert!(g.is_match("a"));
        assert!(g.is_match("a/b/c"));
        assert!(!g.is_match(".git"), "wildcards still refuse a leading dot");
    }

    // -- character classes -------------------------------------------------------

    #[test]
    fn classes_match_sets_and_ranges() {
        assert!(glob("[abc].rs").is_match("b.rs"));
        assert!(!glob("[abc].rs").is_match("d.rs"));
        assert!(glob("[a-z][0-9].rs").is_match("q7.rs"));
        assert!(!glob("[a-z][0-9].rs").is_match("qq.rs"));
    }

    #[test]
    fn negated_classes_exclude_and_never_cross_a_separator() {
        assert!(glob("[!a]bc").is_match("xbc"));
        assert!(!glob("[!a]bc").is_match("abc"));
        assert!(glob("[^a]bc").is_match("xbc"), "'^' is accepted as an alias for '!'");
        assert!(!glob("a[!x]b").is_match("a/b"), "a negated class must not eat the separator");
    }

    #[test]
    fn class_edge_cases_follow_posix() {
        assert!(glob("[]]").is_match("]"), "a leading ']' is a literal member");
        assert!(glob("[a-]").is_match("-"), "a trailing '-' is a literal member");
        assert!(glob("[a-]").is_match("a"));
        assert!(glob("[-a]").is_match("-"));
        assert!(glob("[\\]]").is_match("]"), "or escape it");
        assert!(glob("[!]]").is_match("a"));
        assert!(!glob("[!]]").is_match("]"));
    }

    #[test]
    fn class_refuses_a_backwards_range() {
        let e = err("[z-a]");
        assert_eq!(e.code, TextErrorCode::MalformedPattern);
        assert!(e.detail.contains("backwards"), "{}", e.detail);
        assert_eq!(e.offset, Some(1));
    }

    // -- alternation ---------------------------------------------------------------

    #[test]
    fn braces_alternate() {
        let g = glob("src/*.{rs,toml}");
        assert!(g.is_match("src/main.rs"));
        assert!(g.is_match("src/Cargo.toml"));
        assert!(!g.is_match("src/main.rb"));
    }

    #[test]
    fn braces_nest_and_may_contain_separators() {
        let g = glob("{a,{b,c}}/x");
        assert!(g.is_match("a/x"));
        assert!(g.is_match("b/x"));
        assert!(g.is_match("c/x"));
        assert!(!g.is_match("d/x"));
        assert!(glob("{a/b,c}").is_match("a/b"));
        assert!(glob("{a/b,c}").is_match("c"));
    }

    #[test]
    fn empty_alternative_matches_nothing_at_all() {
        let g = glob("file{,.bak}");
        assert!(g.is_match("file"));
        assert!(g.is_match("file.bak"));
        assert!(!g.is_match("file.tmp"));
    }

    #[test]
    fn unmatched_closing_brace_and_comma_are_literal() {
        assert!(glob("a}b").is_match("a}b"));
        assert!(glob("a,b").is_match("a,b"));
    }

    #[test]
    fn brace_depth_is_capped() {
        let deep = nested(MAX_BRACE_DEPTH);
        let g = compile_glob(&deep, &GlobOptions::default(), &TextLimits::DEFAULT).unwrap();
        assert!(g.is_match("a"));
        assert!(g.is_match("b"));

        let deeper = nested(MAX_BRACE_DEPTH + 1);
        let e = compile_glob(&deeper, &GlobOptions::default(), &TextLimits::DEFAULT).unwrap_err();
        assert_eq!(e.code, TextErrorCode::LimitExceeded);
        assert!(e.detail.contains("nested"), "{}", e.detail);
    }

    // -- escaping -------------------------------------------------------------------

    #[test]
    fn backslash_escapes_metacharacters() {
        assert!(glob("a\\*b").is_match("a*b"));
        assert!(!glob("a\\*b").is_match("axb"));
        assert!(glob("a\\?b").is_match("a?b"));
        assert!(glob("\\[abc\\]").is_match("[abc]"));
        assert!(glob("a\\\\b").is_match("a\\b"));
        assert!(glob("\\{a\\}").is_match("{a}"));
    }

    // -- malformed patterns -----------------------------------------------------------

    #[test]
    fn unclosed_bracket_names_its_position() {
        let e = err("src/[abc");
        assert_eq!(e.code, TextErrorCode::MalformedPattern);
        assert_eq!(e.offset, Some(4));
        assert!(e.detail.contains("unclosed '['"), "{}", e.detail);
    }

    #[test]
    fn unclosed_brace_names_its_position() {
        let e = err("src/{a,b");
        assert_eq!(e.code, TextErrorCode::MalformedPattern);
        assert_eq!(e.offset, Some(4));
        assert!(e.detail.contains("unclosed '{'"), "{}", e.detail);
    }

    #[test]
    fn trailing_backslash_is_refused() {
        let e = err("src/a\\");
        assert_eq!(e.code, TextErrorCode::MalformedPattern);
        assert_eq!(e.offset, Some(5));
        assert!(e.detail.contains("lone '\\'"), "{}", e.detail);
    }

    #[test]
    fn globstar_wedged_inside_a_segment_is_refused() {
        for (pattern, offset) in
            [("a**b", 1usize), ("a**", 1), ("**b", 2), ("a/***/b", 4), ("{**,a}", 1)]
        {
            let e = err(pattern);
            assert_eq!(e.code, TextErrorCode::MalformedPattern, "{pattern}");
            assert_eq!(e.offset, Some(offset), "{pattern}: {}", e.detail);
            assert!(e.detail.contains("'**'"), "{pattern}: {}", e.detail);
        }
    }

    #[test]
    fn a_metacharacter_separator_is_refused() {
        let options = GlobOptions { separator: '*', ..GlobOptions::default() };
        let e = compile_glob("a", &options, &TextLimits::DEFAULT).unwrap_err();
        assert_eq!(e.code, TextErrorCode::MalformedPattern);
        assert!(e.detail.contains("metacharacter"), "{}", e.detail);
    }

    // -- options ----------------------------------------------------------------------

    #[test]
    fn case_insensitive_folds_ascii_only() {
        let options = GlobOptions { case_insensitive: true, ..GlobOptions::default() };
        assert!(with(options, "*.RS").is_match("main.rs"));
        assert!(with(options, "[a-z].rs").is_match("Q.rs"));
        assert!(!with(options, "É.rs").is_match("é.rs"), "no Unicode case tables here");
        assert!(!glob("*.RS").is_match("main.rs"));
    }

    #[test]
    fn leading_dot_is_hidden_from_wildcards_by_default() {
        assert!(!glob("*").is_match(".git"));
        assert!(!glob("?git").is_match(".git"));
        assert!(!glob("[.]git").is_match(".git"), "even a class is a wildcard here");
        assert!(glob(".*").is_match(".git"), "an explicit dot still matches");
        assert!(!glob("**/*").is_match("a/.env"));
        assert!(glob("**/*").is_match("a/env"));
    }

    #[test]
    fn allow_leading_dot_opens_wildcards_up() {
        let options = GlobOptions { allow_leading_dot: true, ..GlobOptions::default() };
        assert!(with(options, "*").is_match(".git"));
        assert!(with(options, "**/*").is_match("a/.env"));
        assert!(with(options, "[.]git").is_match(".git"));
    }

    #[test]
    fn a_custom_separator_repartitions_the_path() {
        let options = GlobOptions { separator: ':', ..GlobOptions::default() };
        assert!(with(options, "*:b").is_match("a:b"));
        assert!(!with(options, "*").is_match("a:b"));
        assert!(with(options, "*").is_match("a/b"), "'/' is just a character now");
        assert!(with(options, "a:**:b").is_match("a:b"));
    }

    #[test]
    fn backslash_separator_disables_escapes() {
        let options = GlobOptions { separator: '\\', ..GlobOptions::default() };
        let g = with(options, "src\\**\\*.rs");
        assert!(g.is_match("src\\main.rs"));
        assert!(g.is_match("src\\a\\b\\main.rs"));
        assert!(!g.is_match("src/main.rs"));
        // A lone trailing backslash is a separator, not a dangling escape.
        assert!(with(options, "src\\").is_match("src\\"));
    }

    // -- Unicode -------------------------------------------------------------------------

    #[test]
    fn wildcards_count_characters_not_bytes() {
        assert!(glob("?").is_match("é"), "one two-byte character is one '?'");
        assert!(glob("?").is_match("🙂"), "one four-byte character is one '?'");
        assert!(!glob("?").is_match("é!"));
        assert!(glob("naïve.*").is_match("naïve.txt"));
        assert!(glob("*é*").is_match("café.rs"));
    }

    #[test]
    fn classes_accept_unicode_ranges_and_combining_marks() {
        assert!(glob("[α-ω].txt").is_match("β.txt"));
        assert!(!glob("[α-ω].txt").is_match("Β.txt"));
        // "e" plus a combining acute is two characters, so it needs two '?'.
        assert!(glob("??.txt").is_match("e\u{301}.txt"));
        assert!(!glob("?.txt").is_match("e\u{301}.txt"));
        assert!(glob("?.txt").is_match("é.txt"), "the precomposed form is one character");
    }

    #[test]
    fn emoji_survive_a_globstar() {
        assert!(glob("**/*.png").is_match("assets/🙂/happy.png"));
        assert!(glob("assets/🙂/*").is_match("assets/🙂/happy.png"));
    }

    // -- adversarial ------------------------------------------------------------------------

    #[test]
    fn catastrophic_backtracking_pattern_stays_linear() {
        let g = glob("a*a*a*a*a*b");
        let path = "a".repeat(30);
        let (matched, steps) = g.run(&path);
        assert!(!matched);
        // A backtracking matcher explores C(34,5)-ish splits here. The state
        // simulation is bounded by path_chars * program_len.
        let ceiling = path.chars().count() * g.program.len() * 4;
        assert!(steps < ceiling, "{steps} steps, ceiling {ceiling}");
        assert!(steps < 5_000, "{steps} steps");
    }

    #[test]
    fn many_globstars_stay_linear() {
        let g = glob("**/a/**/b/**/c");
        let path = format!("{}c", "a/b/".repeat(200));
        let (_, steps) = g.run(&path);
        let ceiling = path.chars().count() * g.program.len() * 4;
        assert!(steps < ceiling, "{steps} steps, ceiling {ceiling}");
    }

    #[test]
    fn a_dead_pattern_stops_scanning_early() {
        // Nothing can match after the first character, so the simulation must
        // abandon the rest of a long path instead of walking it.
        let g = glob("z*");
        let path = "a".repeat(100_000);
        let (matched, steps) = g.run(&path);
        assert!(!matched);
        assert!(steps < 100, "{steps} steps for a path of {} chars", path.len());
    }

    #[test]
    fn crlf_and_control_characters_are_just_characters() {
        assert!(glob("a?b").is_match("a\rb"));
        assert!(glob("*").is_match("a\r\nb"));
        assert!(glob("a\r\n*").is_match("a\r\nb"));
        assert!(!glob("a\r\n*").is_match("a\nb"));
    }

    // -- differential against an independent DP reference ---------------------------------------

    /// Textbook edit-table matching for the `?`/`*`/literal subset, written
    /// iteratively and with no shared code with the state simulation. If the
    /// program construction wires a fragment wrongly, the two disagree.
    fn reference_match(pattern: &str, path: &str) -> bool {
        let tokens: Vec<char> = pattern.chars().collect();
        let text: Vec<char> = path.chars().collect();
        let mut table = vec![vec![false; text.len() + 1]; tokens.len() + 1];
        table[0][0] = true;
        for i in 1..=tokens.len() {
            for j in 0..=text.len() {
                table[i][j] = match tokens[i - 1] {
                    '*' => table[i - 1][j] || (j > 0 && table[i][j - 1]),
                    '?' => j > 0 && table[i - 1][j - 1],
                    c => j > 0 && text[j - 1] == c && table[i - 1][j - 1],
                };
            }
        }
        table[tokens.len()][text.len()]
    }

    fn strings_over(alphabet: &[char], max_len: u32) -> Vec<String> {
        let mut out = vec![String::new()];
        let base = alphabet.len() as u32;
        for len in 1..=max_len {
            for mut code in 0..base.pow(len) {
                let mut word = String::new();
                for _ in 0..len {
                    word.push(alphabet[(code % base) as usize]);
                    code /= base;
                }
                out.push(word);
            }
        }
        out
    }

    #[test]
    fn agrees_with_a_dynamic_programming_reference() {
        // No separators and no dots in the corpus, so the two implementations
        // are comparing the same language.
        let patterns = strings_over(&['a', 'b', '*', '?'], 4);
        let paths = strings_over(&['a', 'b'], 4);
        let mut checked = 0usize;
        let mut rejected = 0usize;
        for pattern in &patterns {
            let compiled =
                match compile_glob(pattern, &GlobOptions::default(), &TextLimits::DEFAULT) {
                    Ok(compiled) => compiled,
                    Err(e) => {
                        // The only patterns this corpus can produce that fail
                        // to compile are the ones holding a mid-segment '**'.
                        assert!(pattern.contains("**"), "{pattern:?} refused: {e}");
                        assert_eq!(e.code, TextErrorCode::MalformedPattern);
                        rejected += 1;
                        continue;
                    }
                };
            for path in &paths {
                assert_eq!(
                    compiled.is_match(path),
                    reference_match(pattern, path),
                    "pattern {pattern:?} against path {path:?}"
                );
                checked += 1;
            }
        }
        assert!(checked > 5_000, "only {checked} pairs checked");
        assert!(rejected > 0, "the corpus should contain mid-segment '**' patterns");
    }

    // -- limits and wire shapes -----------------------------------------------------------------

    #[test]
    fn oversized_pattern_is_refused_before_parsing() {
        let pattern = "a".repeat(TextLimits::TINY.max_pattern_bytes + 1);
        let e = compile_glob(&pattern, &GlobOptions::default(), &TextLimits::TINY).unwrap_err();
        assert_eq!(e.code, TextErrorCode::LimitExceeded);
        assert!(e.detail.contains("pattern"), "{}", e.detail);
        // The same pattern is fine under the shipped limits.
        assert!(compile_glob(&pattern, &GlobOptions::default(), &TextLimits::DEFAULT).is_ok());
    }

    #[test]
    fn glob_match_is_the_one_shot_form() {
        assert!(glob_match("src/**/*.rs", "src/a/b.rs").unwrap());
        assert!(!glob_match("src/**/*.rs", "docs/a/b.rs").unwrap());
        let e = glob_match("src/[a", "src/a").unwrap_err();
        assert_eq!(e.code, TextErrorCode::MalformedPattern);
    }

    #[test]
    fn options_serialize_in_camel_case() {
        let json = serde_json::to_string(&GlobOptions::default()).unwrap();
        assert!(json.contains("\"caseInsensitive\":false"), "{json}");
        assert!(json.contains("\"allowLeadingDot\":false"), "{json}");
        assert!(json.contains("\"separator\":\"/\""), "{json}");
        let back: GlobOptions = serde_json::from_str(&json).unwrap();
        assert_eq!(back, GlobOptions::default());
    }

    #[test]
    fn options_accept_partial_json() {
        let parsed: GlobOptions = serde_json::from_str(r#"{"caseInsensitive":true}"#).unwrap();
        assert!(parsed.case_insensitive);
        assert_eq!(parsed.separator, '/');
        assert!(!parsed.allow_leading_dot);
    }

    #[test]
    fn compiled_program_is_fully_wired() {
        for pattern in ["", "a", "*", "**", "a/**/b", "{a,{b,c}}", "[a-z]*", "**/x", "a\\*"] {
            let g = glob(pattern);
            for (index, node) in g.program.iter().enumerate() {
                match node.kind {
                    Kind::Split(first, second) => {
                        assert_ne!(first, UNSET, "{pattern} node {index}");
                        assert_ne!(second, UNSET, "{pattern} node {index}");
                    }
                    Kind::Accept => {}
                    _ => assert_ne!(node.next, UNSET, "{pattern} node {index}"),
                }
            }
        }
    }
}

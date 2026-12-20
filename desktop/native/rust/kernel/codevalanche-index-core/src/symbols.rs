//! Where a name is defined, found by rules that arrive as data.
//!
//! ## Why rules and not a parser
//!
//! A workspace holds every language its owner writes, and a symbol index that
//! understands three of them is worse than one that understands none: the
//! caller cannot tell "this file defines nothing" from "nobody taught me this
//! file's language". So structure is extracted by regexes supplied as data.
//! [`SymbolRuleSet::builtin_for_extension`] ships a set for each language the
//! product sees today and returns `None` for everything else — an absence the
//! caller can branch on — and a caller with a language of its own compiles its
//! own [`SymbolRule`]s without this crate learning anything about it.
//!
//! ## Why line by line, and why anchored
//!
//! Every rule runs against one line at a time, and every rule is compiled with
//! [`RegexOptions::anchored`]. Both halves earn their place. Line by line keeps
//! the text kernel's step budget proportional to a line, so one minified bundle
//! cannot eat the budget of a pass over ten thousand files. Anchored stops a
//! rule that cannot match at column zero from being retried at every column: it
//! dies having visited its own states once, which makes the cost of a line
//! proportional to the rule instead of to the rule times the line.
//!
//! The consequence for rule authors is stated here rather than discovered in
//! production: **a rule matches only at the start of a line**. Leading
//! indentation is matched with `\s*`, and a rule that genuinely needs to match
//! mid-line must begin with `.*` and pay the linear cost that implies.
//!
//! ## What this will get wrong
//!
//! Named. A rule is a regex, not a grammar, so `if(x){` reads as a method call
//! named `if`, a definition split across two lines is missed, and a second
//! definition on the same line is not seen. Each is a wrong answer the caller
//! can look at and disbelieve, which is the trade this module is making against
//! hosting a compiler per language.
//!
//! One class of wrongness is refused outright rather than tolerated. The
//! builtin rules spell identifiers in ASCII, so `def résumé()` would otherwise
//! be reported as a function called `r` — a plausible-looking lie. A captured
//! name that stops in the middle of a word is discarded (see
//! [`SymbolRuleSet::extract`]), which turns that lie into a silence a caller can
//! close by supplying a rule with a wider identifier class.

use serde::{Deserialize, Serialize};

use codevalanche_text_core::lines::split_lines;
use codevalanche_text_core::search::{compile_regex, Match, Regex, RegexOptions};
use codevalanche_text_core::{ByteSpan, TextError, TextErrorCode, TextLimits};

use crate::error::{IndexError, IndexResult};
use crate::limits::IndexLimits;

/// Largest rule pattern accepted, in bytes.
///
/// The text kernel compiles a pattern into a program whose size is what the
/// per-line step budget has to cover; bounding the pattern is the cheapest
/// honest way to bound the program.
const MAX_RULE_PATTERN_BYTES: usize = 512;

/// Longest line a rule is run against, in bytes.
///
/// A line past this is skipped, not truncated and not refused. Truncating would
/// invent a definition that ends where the budget did; refusing would let one
/// generated bundle deny symbols to the whole file it lives in.
const MAX_RULE_LINE_BYTES: usize = 64 * 1024;

/// Regex step budget per byte of line.
///
/// The text kernel's shipping default of 64 is calibrated for whole-file
/// subjects, where a long input pays for a large program. A line is often
/// shorter than the rule that matches it — `}` is one byte and a method rule is
/// two hundred states — so the default would refuse ordinary rules on ordinary
/// lines. This is large enough that any rule the kernel agrees to compile can
/// run on a one-byte line, and the total stays linear because every rule is
/// anchored.
const RULE_STEPS_PER_BYTE: usize = 4096;

/// The envelope every rule match runs inside.
///
/// Only three of these fields reach the regex path — document bytes, pattern
/// bytes, and the step rate. The rest are set to the smallest value that cannot
/// be mistaken for a considered choice.
const LINE_LIMITS: TextLimits = TextLimits {
    max_document_bytes: MAX_RULE_LINE_BYTES,
    max_lines: 1,
    max_line_bytes: MAX_RULE_LINE_BYTES,
    max_diff_edit_distance: 0,
    max_hunks: 0,
    max_matches: 1,
    max_pattern_bytes: MAX_RULE_PATTERN_BYTES,
    max_regex_steps_per_byte: RULE_STEPS_PER_BYTE,
};

/// Anchored, case-sensitive, single-line. See the module docs for why anchored
/// is not negotiable.
const RULE_OPTIONS: RegexOptions = RegexOptions {
    case_insensitive: false,
    multi_line: false,
    dot_matches_newline: false,
    anchored: true,
};

/// What kind of thing a name names.
///
/// Deliberately coarse and shared across languages. A per-language taxonomy
/// would have to be versioned with each ecosystem, and the consumer — a caller
/// deciding what to show a human or feed a model — does not act differently on
/// a Rust `trait` and a TypeScript `interface`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SymbolKind {
    /// A free function: `fn`, `function`, `def`, `func`.
    Function,
    /// A class in a language that has classes.
    Class,
    /// A record with named fields: Rust `struct`, Go `type X struct`.
    Struct,
    /// A closed set of variants.
    Enum,
    /// A contract without an implementation: `interface`, Rust `trait`.
    Interface,
    /// A name for another type: `type X = ...`.
    TypeAlias,
    /// A bound value: `const`, `static`, an all-caps module assignment.
    Const,
    /// A function attached to a type or receiver.
    Method,
    /// A definition site that matters for navigation but fits none of the
    /// above: a Rust `impl` block, a Ruby `module`. Kept rather than dropped
    /// because these are the containers everything else nests inside.
    Other,
}

/// One definition, located.
///
/// `line` and `column` are 1-based and `column` counts Unicode scalar values,
/// matching `codevalanche_text_core::Position` exactly. Two coordinate systems in
/// one product is an off-by-one that surfaces as an edit landing one character
/// left of where a human pointed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Symbol {
    pub name: String,
    pub kind: SymbolKind,
    pub line: usize,
    pub column: usize,
    /// The innermost enclosing definition, guessed. See
    /// [`SymbolRuleSet::extract`] for the heuristic and the case it gets wrong.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    /// True when the rule's export marker was present. What counts as a marker
    /// is the rule's business: `pub` and `export` are keywords, Go's is a
    /// leading capital, Python's is the absence of a leading underscore.
    pub exported: bool,
}

/// One extraction rule: a pattern, and which of its groups mean what.
///
/// Groups rather than a fixed capture layout, because the languages disagree
/// about where the name sits relative to the marker and a rule that had to put
/// them in a fixed order would need a different regex dialect per language.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRule {
    pub kind: SymbolKind,
    /// A pattern in the text kernel's dialect. Compiled anchored, so it matches
    /// at the start of a line only.
    pub pattern: String,
    /// The capture group holding the name. Must be at least 1: group 0 is the
    /// whole match, and a rule that named it would report `pub fn foo` as a
    /// symbol called `pub fn foo`.
    pub name_group: usize,
    /// The capture group whose participation means "visible outside this
    /// module". `None` means the rule cannot tell, which callers must read as
    /// unknown rather than private. Group 0 always participates, so naming it
    /// declares the kind unconditionally exported — which is how a language
    /// whose default visibility is public gets said.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exported_group: Option<usize>,
}

/// A compiled rule set, ready to run against any number of files.
///
/// Compilation is where every refusal lives, so holding one of these is proof
/// that extracting with it is bounded. Compile once per language per pass:
/// [`extract_symbols`] recompiles on every call by design, and a whole-tree
/// pass that notices the cost should hold the set instead.
#[derive(Debug, Clone)]
pub struct SymbolRuleSet {
    rules: Vec<CompiledRule>,
}

#[derive(Debug, Clone)]
struct CompiledRule {
    kind: SymbolKind,
    regex: Regex,
    name_group: usize,
    exported_group: Option<usize>,
}

/// How an open scope ends.
#[derive(Debug, Clone, Copy)]
enum ScopeClose {
    /// Brace depth returning to what it was when the scope opened.
    Brace(i32),
    /// A non-blank line indented no deeper than the opener.
    Indent(usize),
}

#[derive(Debug, Clone)]
struct Scope {
    name: String,
    close: ScopeClose,
}

impl SymbolRuleSet {
    /// Compiles a rule set, refusing anything that could make extraction
    /// unbounded or nonsensical.
    ///
    /// Rule count is bounded by `maxIgnoreRules` — the only rule-count bound the
    /// envelope carries. Reusing it is deliberate: a symbol rule set is scanned
    /// once per line, so an unbounded rule count is an unbounded per-line cost,
    /// and inventing a second knob would mean a caller could bound one rule set
    /// and forget the other.
    ///
    /// A pattern the text kernel rejects comes back as
    /// [`IndexErrorCode::MalformedRule`](crate::IndexErrorCode::MalformedRule)
    /// rather than as a wrapped text-kernel code, because
    /// `IndexErrorCode::is_caller_fixable` is what a caller branches on and the
    /// fix here really is "change the rule".
    pub fn compile(rules: &[SymbolRule], limits: &IndexLimits) -> IndexResult<Self> {
        if rules.len() > limits.max_ignore_rules {
            return Err(IndexError::limit_exceeded(format!(
                "{} symbol rules, limit is {}",
                rules.len(),
                limits.max_ignore_rules
            )));
        }
        let mut compiled = Vec::with_capacity(rules.len());
        for (index, rule) in rules.iter().enumerate() {
            if rule.name_group == 0 {
                return Err(IndexError::malformed_rule(format!(
                    "symbol rule {index} names capture group 0, which is the whole match and not \
                     a name"
                )));
            }
            let regex = compile_regex(&rule.pattern, &RULE_OPTIONS, &LINE_LIMITS)
                .map_err(|error| compile_error(index, &rule.pattern, &error))?;
            let groups = regex.group_count();
            if rule.name_group > groups {
                return Err(IndexError::malformed_rule(format!(
                    "symbol rule {index} names capture group {} but `{}` declares {groups}",
                    rule.name_group, rule.pattern
                )));
            }
            if let Some(marker) = rule.exported_group {
                if marker > groups {
                    return Err(IndexError::malformed_rule(format!(
                        "symbol rule {index} names export group {marker} but `{}` declares \
                         {groups}",
                        rule.pattern
                    )));
                }
            }
            compiled.push(CompiledRule {
                kind: rule.kind,
                regex,
                name_group: rule.name_group,
                exported_group: rule.exported_group,
            });
        }
        Ok(Self { rules: compiled })
    }

    /// The rules the product ships for `extension`, or `None` when it has none.
    ///
    /// `None` is the whole point of this returning an `Option`. A caller that
    /// turns it into an empty rule set has converted "I was never taught this
    /// language" into "this file defines nothing", and the second is a claim
    /// nobody can audit.
    ///
    /// The extension arrives without a dot and is matched case-insensitively,
    /// so it drops straight in from `FileEntry::extension`.
    pub fn builtin_for_extension(extension: &str) -> Option<Vec<SymbolRule>> {
        let table: &[(SymbolKind, &str, usize, Option<usize>)] =
            match extension.to_ascii_lowercase().as_str() {
                "rs" => RUST_RULES,
                "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" => TYPESCRIPT_RULES,
                "py" => PYTHON_RULES,
                "go" => GO_RULES,
                "java" => JAVA_RULES,
                "rb" => RUBY_RULES,
                _ => return None,
            };
        Some(
            table
                .iter()
                .map(|&(kind, pattern, name_group, exported_group)| SymbolRule {
                    kind,
                    pattern: pattern.to_owned(),
                    name_group,
                    exported_group,
                })
                .collect(),
        )
    }

    /// Extracts every definition this rule set can see, in `(line, column,
    /// name)` order.
    ///
    /// ## One symbol per line, first rule wins
    ///
    /// Rules are tried in order and the first that matches a line ends that
    /// line. That is what stops `export const foo = () => {}` from being
    /// reported twice, once as a constant and once as a function, and it makes
    /// rule order part of a rule set's meaning: specific before general.
    ///
    /// ## How `container` is guessed
    ///
    /// One scope stack, two ways a scope closes, and no language switch —
    /// because the rule set is data and does not know which language produced
    /// it. A definition opens a scope when its line either leaves brace depth
    /// higher than it found it, or is followed by a more-indented non-blank
    /// line. The first closes when brace depth comes back; the second closes at
    /// the first non-blank line indented no deeper than the opener. One
    /// mechanism covers `class Foo {`, `class Foo:`, and Ruby's bare
    /// `class Foo`.
    ///
    /// Its known failure is a brace inside a string or a comment. Depth is
    /// counted by scanning characters, so `let closing = "}";` shuts a scope
    /// that is still open and every definition after it in that file gets a
    /// container one level too shallow. Fixing that needs a lexer per language,
    /// which is the thing this crate exists in order not to grow.
    ///
    /// ## Half a name is no name
    ///
    /// A capture whose neighbouring character is a letter, digit, or underscore
    /// is thrown away, whatever the rule intended. An ASCII identifier class run
    /// over `def résumé()` captures `r`, and a symbol table containing `r` is
    /// worse than one containing nothing: the first is a fact a caller will act
    /// on. The rule set is data, so a workspace that needs non-ASCII names
    /// supplies a pattern with a wider class and this guard stops firing.
    ///
    /// Refuses with `LimitExceeded` when the text is larger than
    /// `maxIndexedFileBytes` or the file yields more than
    /// `maxSymbolsPerFile` definitions — a truncated symbol list that looked
    /// complete would be read as "these are all the definitions".
    pub fn extract(&self, text: &str, limits: &IndexLimits) -> IndexResult<Vec<Symbol>> {
        if text.len() as u64 > limits.max_indexed_file_bytes {
            return Err(IndexError::limit_exceeded(format!(
                "symbol extraction was handed {} bytes, limit is {}",
                text.len(),
                limits.max_indexed_file_bytes
            )));
        }

        let lines = split_lines(text);
        let indents: Vec<Option<usize>> =
            lines.iter().map(|line| indent_of(strip_cr(line))).collect();
        let following = following_indents(&indents);

        let mut symbols: Vec<Symbol> = Vec::new();
        let mut scopes: Vec<Scope> = Vec::new();
        let mut depth: i32 = 0;

        for (offset, raw) in lines.iter().enumerate() {
            let line = strip_cr(raw);
            let indent = indents[offset];
            close_scopes(&mut scopes, depth, indent);

            let (opens, closes) = brace_delta(line);
            let depth_after = (depth + opens - closes).max(0);

            if let Some((rule, hit)) = self.first_match(line, offset + 1)? {
                if let Some(name) = hit.group(rule.name_group, line) {
                    if symbols.len() >= limits.max_symbols_per_file {
                        return Err(IndexError::limit_exceeded(format!(
                            "file defines more than {} symbols",
                            limits.max_symbols_per_file
                        )));
                    }
                    let start = hit.groups.get(rule.name_group).copied().flatten();
                    let column = start.map_or(1, |span| line[..span.start].chars().count() + 1);
                    let exported = rule
                        .exported_group
                        .and_then(|group| hit.groups.get(group).copied().flatten())
                        .is_some();
                    symbols.push(Symbol {
                        name: name.to_owned(),
                        kind: rule.kind,
                        line: offset + 1,
                        column,
                        container: scopes.last().map(|scope| scope.name.clone()),
                        exported,
                    });
                    if let Some(close) = opened_scope(depth, depth_after, indent, following[offset])
                    {
                        scopes.push(Scope { name: name.to_owned(), close });
                    }
                }
            }

            depth = depth_after;
        }

        // The scan already walks lines in order, so this sort is a no-op today.
        // It stays because the ordering is a promise of this function, not an
        // accident of the loop that happens to keep it.
        symbols.sort_by(|left, right| {
            (left.line, left.column, &left.name).cmp(&(right.line, right.column, &right.name))
        });
        Ok(symbols)
    }

    /// The first rule that matches this line with a whole, non-empty name.
    fn first_match(
        &self,
        line: &str,
        number: usize,
    ) -> IndexResult<Option<(&CompiledRule, Match)>> {
        if line.len() > MAX_RULE_LINE_BYTES {
            return Ok(None);
        }
        for rule in &self.rules {
            let found = rule
                .regex
                .find_first(line, &LINE_LIMITS)
                .map_err(|error| match_error(number, rule.regex.pattern(), &error))?;
            let Some(found) = found else { continue };
            let Some(span) = found.groups.get(rule.name_group).copied().flatten() else {
                continue;
            };
            if is_whole_name(line, span) {
                return Ok(Some((rule, found)));
            }
        }
        Ok(None)
    }
}

/// Extracts definitions using the builtin rules for `extension`.
///
/// An extension with no rules yields an empty list, which callers must read as
/// "no rules for this language" — [`SymbolRuleSet::builtin_for_extension`]
/// exists so the two can be told apart, and this convenience deliberately
/// cannot tell them apart for you.
///
/// Compiles the rule set on every call. That is right for one file and wrong
/// for ten thousand; a pass over a tree compiles once with
/// [`SymbolRuleSet::compile`] and reuses it.
pub fn extract_symbols(
    text: &str,
    extension: &str,
    limits: &IndexLimits,
) -> IndexResult<Vec<Symbol>> {
    let Some(rules) = SymbolRuleSet::builtin_for_extension(extension) else {
        return Ok(Vec::new());
    };
    SymbolRuleSet::compile(&rules, limits)?.extract(text, limits)
}

// ------------------------------------------------------------------- internals

/// Drops the `\r` a CRLF checkout leaves on every line after `split_lines`.
fn strip_cr(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

/// What an identifier is made of, in the Unicode sense rather than the rules'
/// ASCII one — deliberately wider than any pattern, because this is the test
/// for "the pattern stopped too early".
fn is_name_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// True when `span` is a whole word inside `line`, not a slice out of the middle
/// of one.
fn is_whole_name(line: &str, span: ByteSpan) -> bool {
    if span.end <= span.start || span.end > line.len() {
        return false;
    }
    let before = line.get(..span.start).and_then(|head| head.chars().next_back());
    let after = line.get(span.end..).and_then(|tail| tail.chars().next());
    !before.is_some_and(is_name_char) && !after.is_some_and(is_name_char)
}

/// Leading-whitespace width in scalar values, or `None` for a blank line.
///
/// Blank is `None` rather than zero so an empty line between two nested
/// definitions does not close their scope.
fn indent_of(line: &str) -> Option<usize> {
    let rest = line.trim_start();
    if rest.is_empty() {
        return None;
    }
    Some(line[..line.len() - rest.len()].chars().count())
}

/// For each line, the indent of the next non-blank line after it.
///
/// Precomputed in one reverse pass. Looking it up per line instead would make a
/// file of ten thousand blank lines quadratic, which is exactly the shape of
/// input a generated file has.
fn following_indents(indents: &[Option<usize>]) -> Vec<Option<usize>> {
    let mut out = vec![None; indents.len()];
    let mut seen: Option<usize> = None;
    for offset in (0..indents.len()).rev() {
        out[offset] = seen;
        if indents[offset].is_some() {
            seen = indents[offset];
        }
    }
    out
}

/// Opening and closing braces on one line.
///
/// Byte-wise, and blind to strings and comments. See
/// [`SymbolRuleSet::extract`] for what that costs.
fn brace_delta(line: &str) -> (i32, i32) {
    let mut opens = 0;
    let mut closes = 0;
    for byte in line.bytes() {
        match byte {
            b'{' => opens += 1,
            b'}' => closes += 1,
            _ => {}
        }
    }
    (opens, closes)
}

/// Whether a definition on this line opens a container, and how it will close.
fn opened_scope(
    depth: i32,
    depth_after: i32,
    indent: Option<usize>,
    next_indent: Option<usize>,
) -> Option<ScopeClose> {
    if depth_after > depth {
        return Some(ScopeClose::Brace(depth));
    }
    let here = indent?;
    if next_indent.is_some_and(|next| next > here) {
        return Some(ScopeClose::Indent(here));
    }
    None
}

/// Pops every scope this line has left.
fn close_scopes(scopes: &mut Vec<Scope>, depth: i32, indent: Option<usize>) {
    while let Some(top) = scopes.last() {
        let ended = match top.close {
            ScopeClose::Brace(opened_at) => depth <= opened_at,
            ScopeClose::Indent(opened_at) => indent.is_some_and(|here| here <= opened_at),
        };
        if !ended {
            break;
        }
        scopes.pop();
    }
}

fn compile_error(index: usize, pattern: &str, error: &TextError) -> IndexError {
    let detail = format!("symbol rule {index} (`{pattern}`) was refused: {}", error.detail);
    match error.code {
        TextErrorCode::LimitExceeded => IndexError::limit_exceeded(detail),
        _ => IndexError::malformed_rule(detail),
    }
}

/// Wraps a match-time refusal, keeping the text kernel's code so a step-budget
/// exhaustion is not mistaken for a bad rule.
fn match_error(line: usize, pattern: &str, error: &TextError) -> IndexError {
    let mut mapped = IndexError::from_text(error, None);
    mapped.detail = format!("line {line} against `{pattern}`: {}", mapped.detail);
    mapped
}

// ----------------------------------------------------------------------- rules

type RuleRow = (SymbolKind, &'static str, usize, Option<usize>);

/// Rust. `pub` is the export marker; `impl` and `mod` are carried as
/// [`SymbolKind::Other`] because they are the containers everything else nests
/// inside and dropping them would leave every method with no container.
const RUST_RULES: &[RuleRow] = &[
    (
        SymbolKind::Function,
        r#"\s*(pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_][A-Za-z0-9_]*)"#,
        2,
        Some(1),
    ),
    (
        SymbolKind::Struct,
        r"\s*(pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)",
        2,
        Some(1),
    ),
    (SymbolKind::Enum, r"\s*(pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)", 2, Some(1)),
    (
        SymbolKind::Interface,
        r"\s*(pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::TypeAlias,
        r"\s*(pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Const,
        r"\s*(pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Other,
        r"\s*impl(?:<[^>]*>)?\s+(?:[A-Za-z_][A-Za-z0-9_:<>, ]*\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)",
        1,
        None,
    ),
    (SymbolKind::Other, r"\s*(pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)", 2, Some(1)),
];

/// TypeScript and JavaScript, including JSX and the explicit module
/// extensions. `enum` sits before `const` on purpose: `export const enum Foo`
/// otherwise reports a constant named `enum`.
const TYPESCRIPT_RULES: &[RuleRow] = &[
    (
        SymbolKind::Function,
        r"\s*(export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Class,
        r"\s*(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Interface,
        r"\s*(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Enum,
        r"\s*(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::TypeAlias,
        r"\s*(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Const,
        r"\s*(export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Method,
        r"\s*(?:(?:public|private|protected|readonly|static|abstract|override|async|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\([^)]*\)\s*(?::[^{]*)?\{",
        1,
        None,
    ),
];

/// Python. Visibility is a naming convention, so the export marker is the group
/// that only participates when the name does not begin with an underscore.
const PYTHON_RULES: &[RuleRow] = &[
    (
        SymbolKind::Function,
        r"\s*(?:async\s+)?def\s+(([A-Za-z][A-Za-z0-9_]*)|_[A-Za-z0-9_]*)",
        1,
        Some(2),
    ),
    (SymbolKind::Class, r"\s*class\s+(([A-Za-z][A-Za-z0-9_]*)|_[A-Za-z0-9_]*)", 1, Some(2)),
    // `=[^=]` keeps `A == b` from reading as a constant named `A`.
    (SymbolKind::Const, r"\s*([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=[^=]", 1, Some(0)),
];

/// Go. Export is a leading capital, so the marker group is the capital itself
/// and the name is the alternation that wraps both spellings.
const GO_RULES: &[RuleRow] = &[
    (
        SymbolKind::Method,
        r"\s*func\s+\([^)]*\)\s*(([A-Z][A-Za-z0-9_]*)|[a-z_][A-Za-z0-9_]*)",
        1,
        Some(2),
    ),
    (SymbolKind::Function, r"\s*func\s+(([A-Z][A-Za-z0-9_]*)|[a-z_][A-Za-z0-9_]*)", 1, Some(2)),
    (
        SymbolKind::Struct,
        r"\s*type\s+(([A-Z][A-Za-z0-9_]*)|[a-z_][A-Za-z0-9_]*)\s+struct\b",
        1,
        Some(2),
    ),
    (
        SymbolKind::Interface,
        r"\s*type\s+(([A-Z][A-Za-z0-9_]*)|[a-z_][A-Za-z0-9_]*)\s+interface\b",
        1,
        Some(2),
    ),
    (SymbolKind::TypeAlias, r"\s*type\s+(([A-Z][A-Za-z0-9_]*)|[a-z_][A-Za-z0-9_]*)\s", 1, Some(2)),
    (
        SymbolKind::Const,
        r"\s*(?:const|var)\s+(([A-Z][A-Za-z0-9_]*)|[a-z_][A-Za-z0-9_]*)",
        1,
        Some(2),
    ),
];

/// Java. The method rule requires a return type and a `{` on the same line,
/// which is what keeps `return foo(x);` and `for (int i = 0; ...) {` out.
const JAVA_RULES: &[RuleRow] = &[
    (
        SymbolKind::Class,
        r"\s*(?:(?:private|protected|static|final|abstract|sealed)\s+)*(public\s+)?(?:(?:static|final|abstract|sealed)\s+)*class\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Interface,
        r"\s*(?:(?:private|protected|static|final|abstract|sealed)\s+)*(public\s+)?(?:(?:static|final|abstract|sealed)\s+)*interface\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Enum,
        r"\s*(?:(?:private|protected|static|final|abstract)\s+)*(public\s+)?(?:(?:static|final)\s+)*enum\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        2,
        Some(1),
    ),
    (
        SymbolKind::Const,
        r"\s*(?:(?:private|protected)\s+)*(public\s+)?static\s+final\s+(?:[A-Za-z_$][A-Za-z0-9_$.<>\[\], ]*\s+)([A-Za-z_$][A-Za-z0-9_$]*)\s*=",
        2,
        Some(1),
    ),
    (
        SymbolKind::Method,
        r"\s*(?:(?:private|protected|static|final|abstract|synchronized|native)\s+)*(public\s+)?(?:(?:static|final|abstract|synchronized|native)\s+)*(?:[A-Za-z_$][A-Za-z0-9_$.<>\[\], ]*\s+)([A-Za-z_$][A-Za-z0-9_$]*)\([^)]*\)\s*(?:throws\s[^{]*)?\{",
        2,
        Some(1),
    ),
];

/// Ruby. Visibility is declared at runtime with `private`, not lexically, so
/// there is no marker to capture; group 0 records the language's default, which
/// is public. Reporting every Ruby definition as unexported would be a claim,
/// and a false one.
const RUBY_RULES: &[RuleRow] = &[
    (SymbolKind::Method, r"\s*def\s+(?:self\.)?([A-Za-z_][A-Za-z0-9_]*[?!=]?)", 1, Some(0)),
    (SymbolKind::Class, r"\s*class\s+([A-Z][A-Za-z0-9_]*)", 1, Some(0)),
    (SymbolKind::Other, r"\s*module\s+([A-Z][A-Za-z0-9_]*)", 1, Some(0)),
    (SymbolKind::Const, r"\s*([A-Z][A-Z0-9_]*)\s*=[^=]", 1, Some(0)),
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::IndexErrorCode;

    fn extract(text: &str, extension: &str) -> Vec<Symbol> {
        extract_symbols(text, extension, &IndexLimits::DEFAULT).expect("extraction should succeed")
    }

    /// `(name, kind, line, container, exported)` — the shape assertions read in.
    fn shape(symbols: &[Symbol]) -> Vec<(&str, SymbolKind, usize, Option<&str>, bool)> {
        symbols
            .iter()
            .map(|symbol| {
                (
                    symbol.name.as_str(),
                    symbol.kind,
                    symbol.line,
                    symbol.container.as_deref(),
                    symbol.exported,
                )
            })
            .collect()
    }

    fn names(symbols: &[Symbol]) -> Vec<&str> {
        symbols.iter().map(|symbol| symbol.name.as_str()).collect()
    }

    // ------------------------------------------------------------- languages

    #[test]
    fn rust_definitions_carry_their_impl_block_and_pub_marker() {
        let source = "\
pub struct Catalog {
    root: String,
}

impl Catalog {
    pub fn new(root: String) -> Self {
        Self { root }
    }

    fn hidden(&self) {}
}

pub trait Walkable {}
pub enum Verdict { Keep, Drop }
pub type Rules = Vec<String>;
pub const LIMIT: usize = 4;
mod tests {}
";
        assert_eq!(
            shape(&extract(source, "rs")),
            vec![
                ("Catalog", SymbolKind::Struct, 1, None, true),
                ("Catalog", SymbolKind::Other, 5, None, false),
                ("new", SymbolKind::Function, 6, Some("Catalog"), true),
                ("hidden", SymbolKind::Function, 10, Some("Catalog"), false),
                ("Walkable", SymbolKind::Interface, 13, None, true),
                ("Verdict", SymbolKind::Enum, 14, None, true),
                ("Rules", SymbolKind::TypeAlias, 15, None, true),
                ("LIMIT", SymbolKind::Const, 16, None, true),
                ("tests", SymbolKind::Other, 17, None, false),
            ]
        );
    }

    #[test]
    fn rust_trait_impl_and_restricted_pub_are_understood() {
        let source = "\
impl fmt::Display for Catalog {
    pub(crate) fn render(&self) {}
}
pub(super) static COUNT: u32 = 0;
";
        assert_eq!(
            shape(&extract(source, "rs")),
            vec![
                ("Catalog", SymbolKind::Other, 1, None, false),
                ("render", SymbolKind::Function, 2, Some("Catalog"), true),
                ("COUNT", SymbolKind::Const, 4, None, true),
            ]
        );
    }

    #[test]
    fn rust_const_fn_is_a_function_because_the_function_rule_comes_first() {
        let symbols = extract("pub const fn width() -> usize { 1 }\n", "rs");
        assert_eq!(shape(&symbols), vec![("width", SymbolKind::Function, 1, None, true)]);
    }

    #[test]
    fn typescript_export_marker_methods_and_declaration_forms() {
        let source = "\
export interface Options {
  depth: number;
}

export type Verdict = 'keep' | 'drop';
export const LIMIT = 4;
const internal = 1;

export default class Walker {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async walk(): Promise<void> {}
}

export async function run() {}
function helper() {}
";
        assert_eq!(
            shape(&extract(source, "ts")),
            vec![
                ("Options", SymbolKind::Interface, 1, None, true),
                ("Verdict", SymbolKind::TypeAlias, 5, None, true),
                ("LIMIT", SymbolKind::Const, 6, None, true),
                ("internal", SymbolKind::Const, 7, None, false),
                ("Walker", SymbolKind::Class, 9, None, true),
                ("constructor", SymbolKind::Method, 12, Some("Walker"), false),
                ("walk", SymbolKind::Method, 16, Some("Walker"), false),
                ("run", SymbolKind::Function, 19, None, true),
                ("helper", SymbolKind::Function, 20, None, false),
            ]
        );
    }

    #[test]
    fn typescript_const_enum_is_an_enum_not_a_constant_named_enum() {
        let symbols = extract("export const enum Level { Low }\n", "ts");
        assert_eq!(shape(&symbols), vec![("Level", SymbolKind::Enum, 1, None, true)]);
    }

    #[test]
    fn every_javascript_flavour_shares_one_rule_set() {
        for extension in ["ts", "tsx", "js", "jsx", "mts", "cts"] {
            let symbols = extract("export function go() {}\n", extension);
            assert_eq!(names(&symbols), ["go"], "{extension} should use the shared rules");
        }
    }

    #[test]
    fn python_indentation_nests_and_a_leading_underscore_means_private() {
        let source = "\
MAX_DEPTH = 64

class Walker:
    def walk(self):
        pass

    def _private(self):
        pass

async def main():
    pass
";
        assert_eq!(
            shape(&extract(source, "py")),
            vec![
                ("MAX_DEPTH", SymbolKind::Const, 1, None, true),
                ("Walker", SymbolKind::Class, 3, None, true),
                ("walk", SymbolKind::Function, 4, Some("Walker"), true),
                ("_private", SymbolKind::Function, 7, Some("Walker"), false),
                ("main", SymbolKind::Function, 10, None, true),
            ]
        );
    }

    #[test]
    fn python_equality_is_not_a_constant() {
        assert!(extract("A == b\n", "py").is_empty());
        assert_eq!(names(&extract("A = b\n", "py")), ["A"]);
        assert_eq!(names(&extract("MAX: int = 5\n", "py")), ["MAX"]);
    }

    #[test]
    fn go_export_is_the_leading_capital() {
        let source = "\
type Walker struct {
	root string
}

type reader interface {
	Read() error
}

func (w *Walker) Walk() error {
	return nil
}

func helper() {}
const Limit = 4
type Alias = Walker
";
        assert_eq!(
            shape(&extract(source, "go")),
            vec![
                ("Walker", SymbolKind::Struct, 1, None, true),
                ("reader", SymbolKind::Interface, 5, None, false),
                ("Walk", SymbolKind::Method, 9, None, true),
                ("helper", SymbolKind::Function, 13, None, false),
                ("Limit", SymbolKind::Const, 14, None, true),
                ("Alias", SymbolKind::TypeAlias, 15, None, true),
            ],
            "a bare `Read() error` inside an interface body declares no `func` and is not matched"
        );
    }

    #[test]
    fn java_modifiers_pick_out_public_and_keep_control_flow_out() {
        let source = "\
public final class Walker {
    public static final int LIMIT = 4;

    public void walk(String root) {
        if (root != null) {
            return;
        }
        for (int i = 0; i < 3; i++) {
            helper(i);
        }
    }

    private void helper(int depth) {
    }
}

interface Visitor {
}
";
        assert_eq!(
            shape(&extract(source, "java")),
            vec![
                ("Walker", SymbolKind::Class, 1, None, true),
                ("LIMIT", SymbolKind::Const, 2, Some("Walker"), true),
                ("walk", SymbolKind::Method, 4, Some("Walker"), true),
                ("helper", SymbolKind::Method, 13, Some("Walker"), false),
                ("Visitor", SymbolKind::Interface, 17, None, false),
            ]
        );
    }

    #[test]
    fn ruby_nests_by_indentation_and_defaults_to_public() {
        let source = "\
module Codevalanche
  LIMIT = 4

  class Walker
    def walk
      1
    end

    def self.build
      new
    end

    def valid?
      true
    end
  end
end
";
        assert_eq!(
            shape(&extract(source, "rb")),
            vec![
                ("Codevalanche", SymbolKind::Other, 1, None, true),
                ("LIMIT", SymbolKind::Const, 2, Some("Codevalanche"), true),
                ("Walker", SymbolKind::Class, 4, Some("Codevalanche"), true),
                ("walk", SymbolKind::Method, 5, Some("Walker"), true),
                ("build", SymbolKind::Method, 9, Some("Walker"), true),
                ("valid?", SymbolKind::Method, 13, Some("Walker"), true),
            ]
        );
    }

    // ------------------------------------------------------- the unknown case

    #[test]
    fn an_unknown_extension_has_no_rules_and_says_so() {
        assert!(SymbolRuleSet::builtin_for_extension("zig").is_none());
        assert!(SymbolRuleSet::builtin_for_extension("").is_none());
        assert!(SymbolRuleSet::builtin_for_extension("md").is_none());
        // The convenience collapses that to an empty list, which is exactly why
        // the Option-returning entry point exists next to it.
        assert!(extract("fn nope() {}\n", "zig").is_empty());
    }

    #[test]
    fn the_extension_lookup_ignores_case() {
        assert!(SymbolRuleSet::builtin_for_extension("RS").is_some());
        assert_eq!(names(&extract("pub fn go() {}\n", "Rs")), ["go"]);
    }

    // ------------------------------------------------------------- rule flaws

    #[test]
    fn naming_capture_group_zero_is_refused_as_a_caller_fixable_rule_error() {
        let rules = vec![SymbolRule {
            kind: SymbolKind::Function,
            pattern: r"\s*fn\s+(\w+)".to_owned(),
            name_group: 0,
            exported_group: None,
        }];
        let error = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::MalformedRule);
        assert!(error.code.is_caller_fixable());
    }

    #[test]
    fn naming_a_group_the_pattern_does_not_declare_is_refused() {
        let rules = vec![SymbolRule {
            kind: SymbolKind::Function,
            pattern: r"\s*fn\s+(\w+)".to_owned(),
            name_group: 4,
            exported_group: None,
        }];
        let error = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::MalformedRule);
        assert!(error.detail.contains("declares 1"), "{}", error.detail);
    }

    #[test]
    fn an_export_group_past_the_end_is_refused_too() {
        let rules = vec![SymbolRule {
            kind: SymbolKind::Function,
            pattern: r"\s*fn\s+(\w+)".to_owned(),
            name_group: 1,
            exported_group: Some(9),
        }];
        let error = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::MalformedRule);
    }

    #[test]
    fn group_zero_as_the_export_marker_means_unconditionally_exported() {
        let rules = vec![SymbolRule {
            kind: SymbolKind::Function,
            pattern: r"\s*fn\s+(\w+)".to_owned(),
            name_group: 1,
            exported_group: Some(0),
        }];
        let set = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect("compiles");
        let symbols = set.extract("fn go() {}\n", &IndexLimits::DEFAULT).expect("extract");
        assert!(symbols[0].exported);
    }

    #[test]
    fn a_pattern_the_text_kernel_refuses_becomes_a_malformed_rule() {
        for pattern in [r"(?=lookahead)", r"[unclosed", r"\1"] {
            let rules = vec![SymbolRule {
                kind: SymbolKind::Other,
                pattern: pattern.to_owned(),
                name_group: 1,
                exported_group: None,
            }];
            let error = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT)
                .expect_err("the kernel should refuse this");
            assert_eq!(error.code, IndexErrorCode::MalformedRule, "pattern {pattern}");
        }
    }

    #[test]
    fn an_oversized_pattern_is_a_limit_not_a_syntax_error() {
        let rules = vec![SymbolRule {
            kind: SymbolKind::Other,
            pattern: format!("({})", "a".repeat(MAX_RULE_PATTERN_BYTES + 1)),
            name_group: 1,
            exported_group: None,
        }];
        let error = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
    }

    // ------------------------------------------------------------ the bounds

    #[test]
    fn the_rule_count_bound_is_enforced() {
        let rule = SymbolRule {
            kind: SymbolKind::Other,
            pattern: r"\s*x\s+(\w+)".to_owned(),
            name_group: 1,
            exported_group: None,
        };
        let limits = IndexLimits::TINY;
        let at_the_bound = vec![rule.clone(); limits.max_ignore_rules];
        assert!(SymbolRuleSet::compile(&at_the_bound, &limits).is_ok(), "the bound is inclusive");

        let one_over = vec![rule; limits.max_ignore_rules + 1];
        let error = SymbolRuleSet::compile(&one_over, &limits).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
    }

    #[test]
    fn the_builtin_rust_set_fits_inside_the_tiny_envelope() {
        // The tiny envelope exists to prove limits are enforced, not to make the
        // shipping rule sets unusable. Rust is the largest set; if it stops
        // fitting, this fails before a test that uses TINY fails confusingly.
        let rules = SymbolRuleSet::builtin_for_extension("rs").expect("rust has rules");
        assert!(rules.len() <= IndexLimits::TINY.max_ignore_rules, "{} rules", rules.len());
    }

    #[test]
    fn more_symbols_than_the_per_file_cap_is_a_refusal_not_a_silent_truncation() {
        let limits = IndexLimits::TINY;
        let at_the_bound: String =
            (0..limits.max_symbols_per_file).map(|n| format!("fn f{n}() {{}}\n")).collect();
        let symbols = extract_symbols(&at_the_bound, "rs", &limits).expect("the cap is inclusive");
        assert_eq!(symbols.len(), limits.max_symbols_per_file);

        let one_over = format!("{at_the_bound}fn overflow() {{}}\n");
        let error = extract_symbols(&one_over, "rs", &limits).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert!(error.detail.contains("more than 8"), "{}", error.detail);
    }

    #[test]
    fn text_larger_than_the_indexed_file_bound_is_refused() {
        let limits = IndexLimits::TINY;
        let text = "// filler\n".repeat(1 + limits.max_indexed_file_bytes as usize / 10);
        let error = extract_symbols(&text, "rs", &limits).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert!(error.detail.contains("limit is 4096"), "{}", error.detail);
    }

    #[test]
    fn a_line_past_the_rule_line_bound_is_skipped_and_the_file_survives() {
        let monster = "x".repeat(MAX_RULE_LINE_BYTES + 1);
        let source = format!("pub fn before() {{}}\nlet a = \"{monster}\";\npub fn after() {{}}\n");
        let symbols = extract_symbols(&source, "rs", &IndexLimits::DEFAULT).expect("survives");
        assert_eq!(names(&symbols), ["before", "after"]);
    }

    // ------------------------------------------------------------ adversarial

    #[test]
    fn a_pathological_line_stays_inside_its_budget() {
        // Ten thousand characters of nested brackets on one line: the shape that
        // makes a backtracking matcher hang. Anchored rules die at column zero.
        let nested = "([{".repeat(3333);
        assert!(nested.len() >= 9_999);
        let source = format!("pub fn before() {{}}\n{nested}\npub fn after() {{}}\n");
        let symbols = extract_symbols(&source, "rs", &IndexLimits::DEFAULT).expect("in budget");
        assert!(names(&symbols).contains(&"before"));

        // The same length as one enormous run of whitespace, which is the input
        // that makes a leading `\s*` do real work.
        let padded = format!("{}pub fn spaced() {{}}", " ".repeat(10_000));
        let symbols = extract_symbols(&padded, "rs", &IndexLimits::DEFAULT).expect("in budget");
        assert_eq!(names(&symbols), ["spaced"]);
        assert_eq!(symbols[0].column, 10_008, "the column counts the padding");
    }

    #[test]
    fn a_brace_inside_a_string_moves_the_container_and_that_is_documented() {
        // Pinned so the documented failure cannot change silently. The closing
        // brace inside the string literal shuts `Catalog` one line early, and
        // `orphan` comes back with no container even though it is a method.
        let source = "\
impl Catalog {
    pub fn render(&self) -> &str { \"}\" }
    pub fn orphan(&self) {}
}
";
        let symbols = extract(source, "rs");
        assert_eq!(symbols[1].container.as_deref(), Some("Catalog"));
        assert_eq!(symbols[2].name, "orphan");
        assert_eq!(symbols[2].container, None, "the string's brace closed the impl");
    }

    #[test]
    fn a_control_keyword_written_without_a_space_reads_as_a_method() {
        // The other documented failure. `if(x){` is indistinguishable from a
        // method call to a rule that cannot look ahead.
        let symbols = extract("  if(x){\n", "ts");
        assert_eq!(shape(&symbols), vec![("if", SymbolKind::Method, 1, None, false)]);
        // With the space every formatter writes, it is correctly ignored.
        assert!(extract("  if (x) {\n", "ts").is_empty());
    }

    // -------------------------------------------------------------- mechanics

    #[test]
    fn the_first_matching_rule_ends_the_line() {
        // `export const make = () => {}` is a constant and a function. Rule order
        // decides, and the constant rule is first.
        let symbols = extract("export const make = () => {};\n", "ts");
        assert_eq!(shape(&symbols), vec![("make", SymbolKind::Const, 1, None, true)]);

        // A caller that wants the other answer reorders its own set.
        let rules = vec![
            SymbolRule {
                kind: SymbolKind::Function,
                pattern: r"\s*(export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\(".to_owned(),
                name_group: 2,
                exported_group: Some(1),
            },
            SymbolRule {
                kind: SymbolKind::Const,
                pattern: r"\s*(export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)".to_owned(),
                name_group: 2,
                exported_group: Some(1),
            },
        ];
        let set = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect("compiles");
        let symbols =
            set.extract("export const make = () => {};\n", &IndexLimits::DEFAULT).expect("extract");
        assert_eq!(symbols[0].kind, SymbolKind::Function);
    }

    #[test]
    fn columns_count_scalar_values_not_bytes() {
        let rules = vec![SymbolRule {
            kind: SymbolKind::Function,
            pattern: r"\s*✦\s*def\s+([A-Za-z_][A-Za-z0-9_]*)".to_owned(),
            name_group: 1,
            exported_group: None,
        }];
        let set = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect("compiles");
        let line = "✦ def resolve\n";
        let symbols = set.extract(line, &IndexLimits::DEFAULT).expect("extract");
        assert_eq!(symbols[0].column, 7, "seven scalars in, not nine bytes in");
        assert_eq!(line.find("resolve"), Some(8), "the byte offset really is different");
    }

    #[test]
    fn a_non_ascii_identifier_is_missed_rather_than_reported_in_half() {
        let source = "\
LABEL = \"日本語のラベル\"

class Café:
    def résumé_count(self):
        pass

    def plain(self):
        pass
";
        // The ASCII class captures `Caf` and `r`. Both are discarded, so `Café`
        // and `résumé_count` are absent rather than mangled — and `plain` loses
        // its container, because the class that never matched opened no scope.
        // Everything else still lands on the right line.
        assert_eq!(
            shape(&extract(source, "py")),
            vec![
                ("LABEL", SymbolKind::Const, 1, None, true),
                ("plain", SymbolKind::Function, 7, None, true),
            ]
        );
    }

    #[test]
    fn a_rule_with_a_wider_identifier_class_recovers_the_non_ascii_names() {
        // The point of rules-as-data: the ASCII blind spot above is the builtin
        // set's, not the engine's, and a caller closes it without this crate
        // learning a language.
        let name = "[A-Za-z_\u{80}-\u{10FFFF}][A-Za-z0-9_\u{80}-\u{10FFFF}]*";
        let rules = vec![
            SymbolRule {
                kind: SymbolKind::Class,
                pattern: format!("\\s*class\\s+({name})"),
                name_group: 1,
                exported_group: Some(0),
            },
            SymbolRule {
                kind: SymbolKind::Function,
                pattern: format!("\\s*def\\s+({name})"),
                name_group: 1,
                exported_group: Some(0),
            },
        ];
        let set = SymbolRuleSet::compile(&rules, &IndexLimits::DEFAULT).expect("compiles");
        let symbols = set
            .extract(
                "class Café:\n    def résumé_count(self):\n        pass\n",
                &IndexLimits::DEFAULT,
            )
            .expect("extract");
        assert_eq!(
            shape(&symbols),
            vec![
                ("Café", SymbolKind::Class, 1, None, true),
                ("résumé_count", SymbolKind::Function, 2, Some("Café"), true),
            ]
        );
    }

    #[test]
    fn a_crlf_checkout_extracts_the_same_symbols_as_an_lf_one() {
        let lf = "pub struct A {\n    x: u8,\n}\nimpl A {\n    pub fn go(&self) {}\n}\n";
        let crlf = lf.replace('\n', "\r\n");
        assert_eq!(extract(lf, "rs"), extract(&crlf, "rs"));
    }

    #[test]
    fn blank_lines_do_not_close_an_indented_scope() {
        let source = "\
class Walker:
    def first(self):
        pass


    def second(self):
        pass
";
        let symbols = extract(source, "py");
        assert_eq!(symbols[2].name, "second");
        assert_eq!(symbols[2].container.as_deref(), Some("Walker"));
    }

    #[test]
    fn an_empty_file_and_a_file_of_newlines_both_yield_nothing() {
        assert!(extract("", "rs").is_empty());
        assert!(extract("\n\n\n", "rs").is_empty());
        assert!(extract("\n", "py").is_empty());
    }

    #[test]
    fn extraction_is_deterministic_across_runs() {
        let source = "\
export class A {
  one() {}
  two() {}
}
export function three() {}
const four = 4;
";
        let first = extract(source, "ts");
        let second = extract(source, "ts");
        assert_eq!(first, second);
        let ordered: Vec<(usize, usize)> =
            first.iter().map(|symbol| (symbol.line, symbol.column)).collect();
        let mut sorted = ordered.clone();
        sorted.sort_unstable();
        assert_eq!(ordered, sorted, "results come back in line then column order");
    }

    #[test]
    fn the_wire_shape_is_camel_case_over_snake_case_kinds() {
        let symbol = Symbol {
            name: "Rules".to_owned(),
            kind: SymbolKind::TypeAlias,
            line: 3,
            column: 5,
            container: Some("Walker".to_owned()),
            exported: true,
        };
        let json = serde_json::to_string(&symbol).expect("serialize");
        assert!(json.contains(r#""kind":"type_alias""#), "{json}");
        assert!(json.contains(r#""container":"Walker""#), "{json}");
        let back: Symbol = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, symbol);

        let rule = SymbolRule {
            kind: SymbolKind::Method,
            pattern: r"\s*def\s+(\w+)".to_owned(),
            name_group: 1,
            exported_group: Some(0),
        };
        let json = serde_json::to_string(&rule).expect("serialize");
        assert!(json.contains(r#""nameGroup":1"#), "{json}");
        assert!(json.contains(r#""exportedGroup":0"#), "{json}");
        assert_eq!(serde_json::from_str::<SymbolRule>(&json).expect("deserialize"), rule);
    }

    #[test]
    fn a_container_with_no_symbol_after_it_does_not_leak_into_the_next_file_scope() {
        let source = "\
class A {
  one() {}
}
class B {
  two() {}
}
";
        assert_eq!(
            shape(&extract(source, "ts")),
            vec![
                ("A", SymbolKind::Class, 1, None, false),
                ("one", SymbolKind::Method, 2, Some("A"), false),
                ("B", SymbolKind::Class, 4, None, false),
                ("two", SymbolKind::Method, 5, Some("B"), false),
            ]
        );
    }

    #[test]
    fn a_one_line_class_opens_no_scope() {
        let symbols = extract("class A { one() {} }\nclass B {}\n", "ts");
        assert_eq!(
            shape(&symbols),
            vec![
                ("A", SymbolKind::Class, 1, None, false),
                ("B", SymbolKind::Class, 2, None, false)
            ]
        );
    }
}

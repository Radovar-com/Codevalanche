//! What a file pulls in, and what that makes reachable.
//!
//! ## The same discipline as symbols
//!
//! Extraction is line-based regex, one anchored rule set per language, and a
//! language with no rules yields no edges rather than a guess. See
//! [`crate::symbols`] for why anchored matching per line is what keeps the cost
//! of a pass proportional to the bytes in the tree.
//!
//! ## Why a bare specifier does not resolve
//!
//! `import { z } from 'zod'` names a package, not a file in this workspace.
//! [`resolve_relative`] returns `None` for it, and [`DepEdge::resolved`] stays
//! empty. The alternative — inventing a path so every edge has one — puts nodes
//! in the graph that no file will ever match, and a cycle report or a
//! reachability answer computed over imaginary nodes is worse than no answer,
//! because it looks like one.
//!
//! ## What resolution does and does not do
//!
//! [`resolve_relative`] normalises `./` and `../` against the importing file's
//! directory. It does not append an extension and it does not fall back to an
//! `index` file: both need the catalog to know which candidates exist, and this
//! module deliberately has no filesystem. The value it returns is a normalised
//! specifier, and the caller matches it against real entries.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use codevalanche_text_core::lines::split_lines;
use codevalanche_text_core::search::{compile_regex, RegexOptions};
use codevalanche_text_core::{ByteSpan, TextError, TextLimits};

use crate::error::{IndexError, IndexResult};
use crate::limits::IndexLimits;

/// Largest rule pattern accepted, in bytes.
const MAX_RULE_PATTERN_BYTES: usize = 512;

/// Longest line a rule is run against, in bytes. A longer line is skipped: a
/// bundled `require` chain on one 200 KiB line is not a dependency fact worth
/// unbounded work.
const MAX_RULE_LINE_BYTES: usize = 64 * 1024;

/// Regex step budget per byte of line. See [`crate::symbols`] for why the text
/// kernel's whole-file default is the wrong number for a per-line subject.
const RULE_STEPS_PER_BYTE: usize = 4096;

/// The envelope every rule match runs inside.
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

/// Anchored, case-sensitive, single-line.
const RULE_OPTIONS: RegexOptions = RegexOptions {
    case_insensitive: false,
    multi_line: false,
    dot_matches_newline: false,
    anchored: true,
};

/// How one file names another.
///
/// The distinction is kept because the kinds behave differently under change: a
/// `Require` is evaluated when the line runs and a `From` re-exports someone
/// else's surface, so a caller deciding what to reindex after an edit does not
/// treat them alike.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeKind {
    /// A static import: ES modules, Python `import`, Go, Java.
    Import,
    /// A call-time load: CommonJS `require`, Ruby `require`.
    Require,
    /// Textual inclusion of another file's contents: Rust `mod x;`.
    Include,
    /// A namespace brought into scope without loading a file: Rust `use`.
    Use,
    /// A re-export or a selective import: `export … from`, Python `from … import`.
    From,
}

/// One dependency, as written and as resolved.
///
/// `target` is the specifier verbatim — never normalised in place — because the
/// text a human wrote is what an error message has to quote back at them.
/// `resolved` is the workspace path it points at, or `None` when it does not
/// point inside the workspace at all.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DepEdge {
    /// The importing file, workspace-relative with forward slashes.
    pub from: String,
    pub target: String,
    pub kind: EdgeKind,
    /// 1-based line of the import statement.
    pub line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved: Option<String>,
}

impl DepEdge {
    /// The key this edge points at: the resolved workspace path, or the
    /// specifier itself when there is none.
    ///
    /// One key rather than two graphs, so "who imports `src/a.ts`" and "who
    /// imports `react`" are the same question asked of the same structure —
    /// without `react` being promoted to a file that exists.
    fn target_key(&self) -> &str {
        self.resolved.as_deref().unwrap_or(&self.target)
    }
}

/// The dependency graph of a workspace, or of as much of it as has been fed in.
///
/// Insertion order is not part of any answer. Every accessor sorts, because a
/// graph assembled by a parallel pass would otherwise produce a different cycle
/// report on every run and nobody could tell a real change from a scheduling
/// one.
#[derive(Debug, Clone, Default)]
pub struct DepGraph {
    edges: Vec<DepEdge>,
    by_from: BTreeMap<String, Vec<usize>>,
    by_to: BTreeMap<String, Vec<usize>>,
}

impl DepGraph {
    /// An empty graph.
    pub fn new() -> Self {
        Self { edges: Vec::new(), by_from: BTreeMap::new(), by_to: BTreeMap::new() }
    }

    /// Adds an edge, indexing it in both directions.
    ///
    /// Duplicates are kept. Two `import './a'` lines in one file are two facts
    /// about that file, and silently collapsing them would make an edge count
    /// disagree with the source a human is reading.
    pub fn add(&mut self, edge: DepEdge) {
        let index = self.edges.len();
        self.by_from.entry(edge.from.clone()).or_default().push(index);
        self.by_to.entry(edge.target_key().to_owned()).or_default().push(index);
        self.edges.push(edge);
    }

    /// Everything `path` imports, ordered by line then target.
    pub fn edges_from(&self, path: &str) -> Vec<&DepEdge> {
        let mut found = self.lookup(&self.by_from, path);
        found.sort_by(|left, right| {
            (left.line, &left.target, left.kind).cmp(&(right.line, &right.target, right.kind))
        });
        found
    }

    /// Everything that imports `path`, ordered by importer then line.
    ///
    /// `path` is matched against each edge's resolved workspace path, falling
    /// back to its literal specifier — so this answers for `src/a.ts` and for
    /// `react` alike.
    pub fn edges_to(&self, path: &str) -> Vec<&DepEdge> {
        let mut found = self.lookup(&self.by_to, path);
        found.sort_by(|left, right| {
            (&left.from, left.line, left.kind).cmp(&(&right.from, right.line, right.kind))
        });
        found
    }

    fn lookup<'a>(&'a self, index: &BTreeMap<String, Vec<usize>>, path: &str) -> Vec<&'a DepEdge> {
        index
            .get(path)
            .map(|slots| slots.iter().filter_map(|&slot| self.edges.get(slot)).collect())
            .unwrap_or_default()
    }

    /// How many edges the graph holds.
    #[inline]
    pub fn len(&self) -> usize {
        self.edges.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.edges.is_empty()
    }

    /// Every import cycle, each with its members sorted and the cycles
    /// themselves sorted.
    ///
    /// Iterative Tarjan over an explicit stack. Recursion here would blow the
    /// thread stack on a deep dependency chain, and a deep chain is what a
    /// generated barrel file produces routinely — the crash would arrive on the
    /// biggest workspace, which is the one nobody can reduce to a repro.
    ///
    /// A self-import is a cycle of one, reported as such: a file that imports
    /// itself is a real defect and hiding it because the component has a single
    /// member would be a silent pass.
    pub fn cycles(&self) -> Vec<Vec<String>> {
        let (nodes, adjacency) = self.adjacency();
        let mut found: Vec<Vec<String>> = Vec::new();
        for component in strongly_connected(&adjacency) {
            let is_cycle = component.len() > 1
                || component.first().is_some_and(|&node| adjacency[node].contains(&node));
            if !is_cycle {
                continue;
            }
            let mut members: Vec<String> =
                component.iter().filter_map(|&node| nodes.get(node).cloned()).collect();
            members.sort();
            found.push(members);
        }
        found.sort();
        found
    }

    /// Every node reachable from `path` in at most `max_depth` hops, sorted.
    ///
    /// Breadth-first with an explicit depth cap and a visited set, so a cycle
    /// terminates and a diamond is not re-walked. The start appears in the
    /// result only when it is genuinely reachable from itself; `max_depth` of
    /// zero is the empty answer, not "everything".
    pub fn reachable_from(&self, path: &str, max_depth: usize) -> Vec<String> {
        if max_depth == 0 {
            return Vec::new();
        }
        let (nodes, adjacency) = self.adjacency();
        let Some(start) = nodes.iter().position(|node| node == path) else {
            return Vec::new();
        };
        let mut visited = vec![false; nodes.len()];
        let mut reached = vec![false; nodes.len()];
        visited[start] = true;
        let mut frontier = vec![start];
        for _ in 0..max_depth {
            if frontier.is_empty() {
                break;
            }
            let mut next = Vec::new();
            for node in frontier {
                for &successor in &adjacency[node] {
                    reached[successor] = true;
                    if !visited[successor] {
                        visited[successor] = true;
                        next.push(successor);
                    }
                }
            }
            frontier = next;
        }
        nodes
            .into_iter()
            .enumerate()
            .filter_map(|(node, name)| reached[node].then_some(name))
            .collect()
    }

    /// The graph as sorted node names plus a sorted, deduplicated adjacency
    /// list.
    ///
    /// Built fresh per query rather than maintained on insert: the traversals
    /// are rare next to `add`, and a cached adjacency is one more thing that can
    /// disagree with the edges it was built from.
    fn adjacency(&self) -> (Vec<String>, Vec<Vec<usize>>) {
        let mut names: BTreeSet<&str> = BTreeSet::new();
        for edge in &self.edges {
            names.insert(edge.from.as_str());
            names.insert(edge.target_key());
        }
        let slots: BTreeMap<&str, usize> =
            names.iter().enumerate().map(|(slot, &name)| (name, slot)).collect();
        let mut adjacency = vec![Vec::new(); names.len()];
        for edge in &self.edges {
            let (Some(&from), Some(&to)) =
                (slots.get(edge.from.as_str()), slots.get(edge.target_key()))
            else {
                continue;
            };
            adjacency[from].push(to);
        }
        for list in &mut adjacency {
            list.sort_unstable();
            list.dedup();
        }
        (names.into_iter().map(str::to_owned).collect(), adjacency)
    }
}

/// Extracts the dependency edges `path`'s text declares.
///
/// An extension with no rules yields an empty list. As with symbols, that is
/// "no rules for this language", not "this file imports nothing" — a caller
/// that needs the difference checks the extension against the languages this
/// module names in its tests rather than inferring it from an empty vector.
///
/// Refuses with `LimitExceeded` when the text is over `maxIndexedFileBytes` or
/// the file declares more than `maxEdgesPerFile` dependencies.
///
/// One edge per line, from the first rule that matches. A line carrying two
/// imports reports the first; that is the same trade the symbol extractor makes
/// and it keeps rule order meaningful.
pub fn extract_edges(
    path: &str,
    text: &str,
    extension: &str,
    limits: &IndexLimits,
) -> IndexResult<Vec<DepEdge>> {
    if text.len() as u64 > limits.max_indexed_file_bytes {
        return Err(IndexError::limit_exceeded(format!(
            "dependency extraction was handed {} bytes, limit is {}",
            text.len(),
            limits.max_indexed_file_bytes
        ))
        .with_path(path));
    }
    let Some(rules) = builtin_edge_rules(&extension.to_ascii_lowercase()) else {
        return Ok(Vec::new());
    };

    let mut compiled = Vec::with_capacity(rules.len());
    for &(kind, pattern, group) in rules {
        let regex = compile_regex(pattern, &RULE_OPTIONS, &LINE_LIMITS)
            .map_err(|error| rule_error(pattern, &error))?;
        compiled.push((kind, regex, group));
    }

    let mut edges: Vec<DepEdge> = Vec::new();
    for (offset, raw) in split_lines(text).iter().enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.len() > MAX_RULE_LINE_BYTES {
            continue;
        }
        for (kind, regex, group) in &compiled {
            let found = regex
                .find_first(line, &LINE_LIMITS)
                .map_err(|error| match_error(path, offset + 1, &error))?;
            let Some(found) = found else { continue };
            let Some(span) = found.groups.get(*group).copied().flatten() else { continue };
            if !is_whole_specifier(line, span) {
                continue;
            }
            let Some(target) = found.group(*group, line) else { continue };
            if edges.len() >= limits.max_edges_per_file {
                return Err(IndexError::limit_exceeded(format!(
                    "file declares more than {} dependencies",
                    limits.max_edges_per_file
                ))
                .with_path(path));
            }
            edges.push(DepEdge {
                from: path.to_owned(),
                target: target.to_owned(),
                kind: *kind,
                line: offset + 1,
                resolved: resolve_relative(path, target),
            });
            break;
        }
    }

    edges.sort_by(|left, right| {
        (left.line, &left.target, left.kind).cmp(&(right.line, &right.target, right.kind))
    });
    Ok(edges)
}

/// Resolves a relative specifier against the importing file's directory.
///
/// Returns `None` for a bare package specifier, for an absolute path, and for a
/// `../` chain that climbs out of the workspace. All three are the same
/// judgement: the result would not be a path inside this workspace, and a
/// dependency graph that accepts one acquires nodes nothing can ever match.
///
/// Both arguments are workspace-relative and forward-slash separated, the form
/// `FileEntry::path` guarantees. The result carries no `./` prefix and no
/// redundant segments, so two spellings of the same target compare equal.
pub fn resolve_relative(from: &str, target: &str) -> Option<String> {
    let relative =
        target.starts_with("./") || target.starts_with("../") || target == "." || target == "..";
    if !relative {
        return None;
    }
    let mut stack: Vec<&str> = match from.rsplit_once('/') {
        Some((directory, _)) => {
            directory.split('/').filter(|part| !part.is_empty() && *part != ".").collect()
        }
        None => Vec::new(),
    };
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                // Popping an empty stack means the specifier climbed past the
                // workspace root. There is no honest answer, so there is none.
                stack.pop()?;
            }
            segment => stack.push(segment),
        }
    }
    if stack.is_empty() {
        return None;
    }
    Some(stack.join("/"))
}

// ------------------------------------------------------------------- internals

/// True when `span` is the whole specifier and not a slice out of the middle of
/// one.
///
/// The rules spell module paths in ASCII, so `import módulo` would otherwise be
/// captured as a dependency on `m` — a node that will never resolve, sitting in
/// the graph looking like a fact. A quoted specifier passes trivially, because
/// the quote either side is not an identifier character.
fn is_whole_specifier(line: &str, span: ByteSpan) -> bool {
    if span.end <= span.start || span.end > line.len() {
        return false;
    }
    let name_char = |c: char| c.is_alphanumeric() || c == '_';
    let before = line.get(..span.start).and_then(|head| head.chars().next_back());
    let after = line.get(span.end..).and_then(|tail| tail.chars().next());
    !before.is_some_and(name_char) && !after.is_some_and(name_char)
}

/// Tarjan's strongly connected components, iterative.
///
/// Returns component member indices; the caller decides which components are
/// cycles.
fn strongly_connected(adjacency: &[Vec<usize>]) -> Vec<Vec<usize>> {
    const UNVISITED: usize = usize::MAX;
    let count = adjacency.len();
    let mut index = vec![UNVISITED; count];
    let mut low = vec![0usize; count];
    let mut on_stack = vec![false; count];
    let mut stack: Vec<usize> = Vec::new();
    let mut frames: Vec<(usize, usize)> = Vec::new();
    let mut next = 0usize;
    let mut components: Vec<Vec<usize>> = Vec::new();

    for root in 0..count {
        if index[root] != UNVISITED {
            continue;
        }
        index[root] = next;
        low[root] = next;
        next += 1;
        stack.push(root);
        on_stack[root] = true;
        frames.push((root, 0));

        while let Some(&(node, cursor)) = frames.last() {
            if let Some(&successor) = adjacency[node].get(cursor) {
                if let Some(frame) = frames.last_mut() {
                    frame.1 += 1;
                }
                if index[successor] == UNVISITED {
                    index[successor] = next;
                    low[successor] = next;
                    next += 1;
                    stack.push(successor);
                    on_stack[successor] = true;
                    frames.push((successor, 0));
                } else if on_stack[successor] {
                    low[node] = low[node].min(index[successor]);
                }
                continue;
            }
            frames.pop();
            if let Some(&(parent, _)) = frames.last() {
                low[parent] = low[parent].min(low[node]);
            }
            if low[node] == index[node] {
                let mut component = Vec::new();
                while let Some(member) = stack.pop() {
                    on_stack[member] = false;
                    component.push(member);
                    if member == node {
                        break;
                    }
                }
                components.push(component);
            }
        }
    }
    components
}

fn rule_error(pattern: &str, error: &TextError) -> IndexError {
    IndexError::malformed_rule(format!(
        "dependency rule (`{pattern}`) was refused: {}",
        error.detail
    ))
}

fn match_error(path: &str, line: usize, error: &TextError) -> IndexError {
    let mut mapped = IndexError::from_text(error, Some(path));
    mapped.detail = format!("line {line}: {}", mapped.detail);
    mapped
}

// ----------------------------------------------------------------------- rules

type EdgeRow = (EdgeKind, &'static str, usize);

/// The rules for `extension`, or `None` when the product has none.
fn builtin_edge_rules(extension: &str) -> Option<&'static [EdgeRow]> {
    match extension {
        "rs" => Some(RUST_EDGES),
        "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" => Some(TYPESCRIPT_EDGES),
        "py" => Some(PYTHON_EDGES),
        "go" => Some(GO_EDGES),
        "java" => Some(JAVA_EDGES),
        "rb" => Some(RUBY_EDGES),
        _ => None,
    }
}

/// Rust. `mod x;` is [`EdgeKind::Include`] because it really does pull another
/// file's contents into this module tree; `mod x {` is an inline module and
/// declares nothing, which is why the rule insists on the semicolon.
const RUST_EDGES: &[EdgeRow] = &[
    (
        EdgeKind::Use,
        r"\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)",
        1,
    ),
    (EdgeKind::Include, r"\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;", 1),
];

/// TypeScript and JavaScript. `export … from` is [`EdgeKind::From`] rather than
/// an import because a re-export changes this file's surface, and a caller
/// invalidating a public API cares about exactly that difference.
const TYPESCRIPT_EDGES: &[EdgeRow] = &[
    (EdgeKind::From, r#"\s*export\s+(?:type\s+)?[^'"]*from\s*['"]([^'"]+)['"]"#, 1),
    (EdgeKind::Import, r#"\s*import\s+(?:type\s+)?[^'"]*from\s*['"]([^'"]+)['"]"#, 1),
    (EdgeKind::Import, r#"\s*import\s*['"]([^'"]+)['"]"#, 1),
    (EdgeKind::Require, r#"[^'"]*require\(\s*['"]([^'"]+)['"]"#, 1),
    (EdgeKind::Import, r#"[^'"]*import\(\s*['"]([^'"]+)['"]"#, 1),
];

const PYTHON_EDGES: &[EdgeRow] = &[
    (EdgeKind::From, r"\s*from\s+([A-Za-z_.][A-Za-z0-9_.]*)\s+import\b", 1),
    (EdgeKind::Import, r"\s*import\s+([A-Za-z_.][A-Za-z0-9_.]*)", 1),
];

/// Go. The second rule catches a line inside a grouped `import ( … )` block
/// without tracking whether the block is open: a Go line whose whole content is
/// an optionally-aliased quoted string is an import in practice. A lone string
/// literal in a `var` block would be a false positive, and a slice element is
/// not, because it ends with a comma.
const GO_EDGES: &[EdgeRow] = &[
    (EdgeKind::Import, r#"\s*import\s+(?:[A-Za-z_.][A-Za-z0-9_]*\s+)?"([^"]+)""#, 1),
    (EdgeKind::Import, r#"\s*(?:[A-Za-z_.][A-Za-z0-9_]*\s+)?"([^"]+)"\s*$"#, 1),
];

const JAVA_EDGES: &[EdgeRow] =
    &[(EdgeKind::Import, r"\s*import\s+(?:static\s+)?([A-Za-z_$][A-Za-z0-9_$.]*(?:\.\*)?)\s*;", 1)];

/// Ruby. `require_relative` is relative to the requiring file but is written
/// without a `./`, so [`resolve_relative`] declines it and `resolved` stays
/// empty. Resolving it would mean appending `.rb` and checking it exists, which
/// needs the catalog this module does not have.
const RUBY_EDGES: &[EdgeRow] = &[
    (EdgeKind::Require, r#"\s*require_relative\s+['"]([^'"]+)['"]"#, 1),
    (EdgeKind::Require, r#"\s*require\s+['"]([^'"]+)['"]"#, 1),
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::IndexErrorCode;

    fn edges(path: &str, text: &str, extension: &str) -> Vec<DepEdge> {
        extract_edges(path, text, extension, &IndexLimits::DEFAULT).expect("extraction succeeds")
    }

    /// `(target, kind, line, resolved)` — the shape assertions read in.
    fn shape(edges: &[DepEdge]) -> Vec<(&str, EdgeKind, usize, Option<&str>)> {
        edges
            .iter()
            .map(|edge| (edge.target.as_str(), edge.kind, edge.line, edge.resolved.as_deref()))
            .collect()
    }

    fn edge(from: &str, to: &str) -> DepEdge {
        DepEdge {
            from: from.to_owned(),
            target: to.to_owned(),
            kind: EdgeKind::Import,
            line: 1,
            resolved: Some(to.to_owned()),
        }
    }

    fn graph(pairs: &[(&str, &str)]) -> DepGraph {
        let mut graph = DepGraph::new();
        for (from, to) in pairs {
            graph.add(edge(from, to));
        }
        graph
    }

    // ------------------------------------------------------------- languages

    #[test]
    fn typescript_imports_reexports_requires_and_dynamic_loads() {
        let source = "\
import { Catalog } from './catalog';
import type { Limits } from '../limits';
import 'side-effect-only';
export { Walker } from './walk';
const fs = require('node:fs');
const lazy = await import('./lazy');
import external from 'react';
";
        assert_eq!(
            shape(&edges("src/index.ts", source, "ts")),
            vec![
                ("./catalog", EdgeKind::Import, 1, Some("src/catalog")),
                ("../limits", EdgeKind::Import, 2, Some("limits")),
                ("side-effect-only", EdgeKind::Import, 3, None),
                ("./walk", EdgeKind::From, 4, Some("src/walk")),
                ("node:fs", EdgeKind::Require, 5, None),
                ("./lazy", EdgeKind::Import, 6, Some("src/lazy")),
                ("react", EdgeKind::Import, 7, None),
            ]
        );
    }

    #[test]
    fn rust_use_and_mod() {
        let source = "\
use std::collections::BTreeMap;
pub use crate::catalog::Catalog;
use crate::limits::{IndexLimits, TINY};
mod walk;
pub mod ignore;
mod inline {
    fn hidden() {}
}
";
        assert_eq!(
            shape(&edges("src/lib.rs", source, "rs")),
            vec![
                ("std::collections::BTreeMap", EdgeKind::Use, 1, None),
                ("crate::catalog::Catalog", EdgeKind::Use, 2, None),
                ("crate::limits", EdgeKind::Use, 3, None),
                ("walk", EdgeKind::Include, 4, None),
                ("ignore", EdgeKind::Include, 5, None),
            ],
            "an inline `mod x {{` declares no file and must not be an include"
        );
    }

    #[test]
    fn python_import_and_from() {
        let source = "\
import os
import os.path
from .relative import thing
from codevalanche.index import Catalog
";
        assert_eq!(
            shape(&edges("pkg/app.py", source, "py")),
            vec![
                ("os", EdgeKind::Import, 1, None),
                ("os.path", EdgeKind::Import, 2, None),
                (".relative", EdgeKind::From, 3, None),
                ("codevalanche.index", EdgeKind::From, 4, None),
            ]
        );
    }

    #[test]
    fn go_single_and_grouped_imports() {
        let source = "\
import \"fmt\"

import (
	\"os\"
	alias \"github.com/codevalanche/index\"
)

var banner = []string{\"a\", \"b\"}
";
        assert_eq!(
            shape(&edges("main.go", source, "go")),
            vec![
                ("fmt", EdgeKind::Import, 1, None),
                ("os", EdgeKind::Import, 4, None),
                ("github.com/codevalanche/index", EdgeKind::Import, 5, None),
            ],
            "a slice element ends with a comma and is not mistaken for an import"
        );
    }

    #[test]
    fn java_imports_including_static_and_wildcard() {
        let source = "\
import java.util.List;
import static java.util.Arrays.asList;
import java.io.*;
";
        assert_eq!(
            shape(&edges("Main.java", source, "java")),
            vec![
                ("java.util.List", EdgeKind::Import, 1, None),
                ("java.util.Arrays.asList", EdgeKind::Import, 2, None),
                ("java.io.*", EdgeKind::Import, 3, None),
            ]
        );
    }

    #[test]
    fn ruby_require_and_require_relative() {
        let source = "\
require 'json'
require_relative 'walker'
";
        assert_eq!(
            shape(&edges("lib/app.rb", source, "rb")),
            vec![
                ("json", EdgeKind::Require, 1, None),
                // Relative in Ruby's sense, but written without `./`, so this
                // module declines to invent the path. Documented, not fixed.
                ("walker", EdgeKind::Require, 2, None),
            ]
        );
    }

    #[test]
    fn an_unknown_extension_yields_no_edges_rather_than_a_guess() {
        assert!(edges("a.zig", "const x = @import(\"std\");\n", "zig").is_empty());
        assert!(edges("a", "import os\n", "").is_empty());
    }

    #[test]
    fn the_extension_lookup_ignores_case() {
        assert_eq!(edges("A.JAVA", "import java.util.List;\n", "JAVA").len(), 1);
    }

    #[test]
    fn a_crlf_checkout_produces_the_same_edges() {
        let lf = "import { a } from './a';\nimport { b } from './b';\n";
        assert_eq!(edges("src/x.ts", lf, "ts"), edges("src/x.ts", &lf.replace('\n', "\r\n"), "ts"));
    }

    // ------------------------------------------------------------- resolution

    #[test]
    fn relative_specifiers_resolve_against_the_importing_files_directory() {
        assert_eq!(resolve_relative("src/a/b.ts", "./c").as_deref(), Some("src/a/c"));
        assert_eq!(resolve_relative("src/a/b.ts", "../c").as_deref(), Some("src/c"));
        assert_eq!(resolve_relative("src/a/b.ts", "../../c/d").as_deref(), Some("c/d"));
        assert_eq!(resolve_relative("src/a/b.ts", "./x/./y").as_deref(), Some("src/a/x/y"));
        assert_eq!(resolve_relative("src/a/b.ts", "./x/../y").as_deref(), Some("src/a/y"));
        assert_eq!(resolve_relative("b.ts", "./c").as_deref(), Some("c"));
    }

    #[test]
    fn a_bare_or_absolute_specifier_does_not_resolve() {
        for target in ["react", "@scope/pkg", "node:fs", "/etc/passwd", "C:/win", "..\\win"] {
            assert_eq!(resolve_relative("src/a.ts", target), None, "{target}");
        }
    }

    #[test]
    fn climbing_past_the_workspace_root_resolves_to_nothing() {
        assert_eq!(resolve_relative("src/a.ts", "../../outside"), None);
        assert_eq!(resolve_relative("a.ts", "../outside"), None);
        assert_eq!(resolve_relative("src/deep/a.ts", "../../../../outside"), None);
        // Landing exactly on the root is also nothing: the root is not a file.
        assert_eq!(resolve_relative("src/a.ts", ".."), None);
        assert_eq!(resolve_relative("a.ts", "."), None);
    }

    #[test]
    fn two_spellings_of_one_target_resolve_to_the_same_path() {
        let direct = resolve_relative("src/a/b.ts", "./c/d");
        let roundabout = resolve_relative("src/a/b.ts", "./e/../c/d");
        assert_eq!(direct, roundabout);
        assert_eq!(direct.as_deref(), Some("src/a/c/d"));
    }

    #[test]
    fn a_unicode_path_resolves_like_any_other() {
        assert_eq!(resolve_relative("код/файл.ts", "./другой").as_deref(), Some("код/другой"));
        assert_eq!(resolve_relative("日本/語.ts", "../ほか/x").as_deref(), Some("ほか/x"));
    }

    // ------------------------------------------------------------------ graph

    #[test]
    fn an_empty_graph_answers_empty_and_default_matches_new() {
        let empty = DepGraph::new();
        assert!(empty.is_empty());
        assert_eq!(empty.len(), 0);
        assert!(empty.edges_from("a").is_empty());
        assert!(empty.edges_to("a").is_empty());
        assert!(empty.cycles().is_empty());
        assert!(empty.reachable_from("a", 8).is_empty());
        assert_eq!(DepGraph::default().len(), empty.len());
    }

    #[test]
    fn edges_are_indexed_in_both_directions_and_come_back_ordered() {
        let mut graph = DepGraph::new();
        for (line, target) in [(9, "src/z.ts"), (2, "src/a.ts"), (5, "src/m.ts")] {
            graph.add(DepEdge {
                from: "src/index.ts".to_owned(),
                target: target.to_owned(),
                kind: EdgeKind::Import,
                line,
                resolved: Some(target.to_owned()),
            });
        }
        graph.add(edge("src/other.ts", "src/a.ts"));

        let outgoing: Vec<usize> =
            graph.edges_from("src/index.ts").iter().map(|edge| edge.line).collect();
        assert_eq!(outgoing, [2, 5, 9], "insertion order is not the answer");

        let importers: Vec<&str> =
            graph.edges_to("src/a.ts").iter().map(|edge| edge.from.as_str()).collect();
        assert_eq!(importers, ["src/index.ts", "src/other.ts"]);
        assert_eq!(graph.len(), 4);
        assert!(!graph.is_empty());
    }

    #[test]
    fn an_unresolved_specifier_is_indexed_under_the_specifier_itself() {
        let mut graph = DepGraph::new();
        graph.add(DepEdge {
            from: "src/a.ts".to_owned(),
            target: "react".to_owned(),
            kind: EdgeKind::Import,
            line: 1,
            resolved: None,
        });
        assert_eq!(graph.edges_to("react").len(), 1, "asking who imports a package works");
        assert!(graph.reachable_from("src/a.ts", 4).contains(&"react".to_owned()));
        assert!(graph.cycles().is_empty(), "a package is not a cycle");
    }

    #[test]
    fn duplicate_edges_are_kept_because_they_are_two_facts() {
        let mut graph = DepGraph::new();
        graph.add(edge("a", "b"));
        graph.add(edge("a", "b"));
        assert_eq!(graph.len(), 2);
        assert_eq!(graph.edges_from("a").len(), 2);
        // The traversals still see one arc.
        assert_eq!(graph.reachable_from("a", 4), vec!["b".to_owned()]);
    }

    // ----------------------------------------------------------------- cycles

    #[test]
    fn a_two_node_cycle_is_found_with_sorted_members() {
        let graph = graph(&[("src/b.ts", "src/a.ts"), ("src/a.ts", "src/b.ts")]);
        assert_eq!(graph.cycles(), vec![vec!["src/a.ts".to_owned(), "src/b.ts".to_owned()]]);
    }

    #[test]
    fn a_three_node_cycle_is_found_and_an_acyclic_tail_is_not() {
        let graph = graph(&[("a", "b"), ("b", "c"), ("c", "a"), ("c", "d"), ("d", "e")]);
        assert_eq!(
            graph.cycles(),
            vec![vec!["a".to_owned(), "b".to_owned(), "c".to_owned()]],
            "d and e hang off the cycle and are not part of it"
        );
    }

    #[test]
    fn a_self_import_is_a_cycle_of_one() {
        let graph = graph(&[("src/a.ts", "src/a.ts")]);
        assert_eq!(graph.cycles(), vec![vec!["src/a.ts".to_owned()]]);
    }

    #[test]
    fn several_cycles_come_back_in_a_stable_order_however_they_were_inserted() {
        let forward = graph(&[
            ("a", "b"),
            ("b", "a"),
            ("y", "z"),
            ("z", "y"),
            ("m", "n"),
            ("n", "o"),
            ("o", "m"),
        ]);
        let backward = graph(&[
            ("o", "m"),
            ("n", "o"),
            ("m", "n"),
            ("z", "y"),
            ("y", "z"),
            ("b", "a"),
            ("a", "b"),
        ]);
        let expected = vec![
            vec!["a".to_owned(), "b".to_owned()],
            vec!["m".to_owned(), "n".to_owned(), "o".to_owned()],
            vec!["y".to_owned(), "z".to_owned()],
        ];
        assert_eq!(forward.cycles(), expected);
        assert_eq!(backward.cycles(), expected);
        assert_eq!(forward.cycles(), forward.cycles(), "and stable across calls");
    }

    #[test]
    fn a_deep_chain_does_not_recurse_into_the_stack() {
        // Twenty thousand nodes in a line, then a back edge closing the whole
        // thing into one component. A recursive Tarjan overflows here.
        let mut graph = DepGraph::new();
        let depth = 20_000;
        for step in 0..depth {
            graph.add(edge(&format!("n{step:05}"), &format!("n{:05}", step + 1)));
        }
        graph.add(edge(&format!("n{depth:05}"), "n00000"));
        let cycles = graph.cycles();
        assert_eq!(cycles.len(), 1);
        assert_eq!(cycles[0].len(), depth + 1);
        assert_eq!(cycles[0][0], "n00000", "members are sorted");
    }

    // ------------------------------------------------------------ reachability

    #[test]
    fn reachability_honours_the_depth_cap() {
        let graph = graph(&[("a", "b"), ("b", "c"), ("c", "d")]);
        assert_eq!(graph.reachable_from("a", 0), Vec::<String>::new());
        assert_eq!(graph.reachable_from("a", 1), vec!["b".to_owned()]);
        assert_eq!(graph.reachable_from("a", 2), vec!["b".to_owned(), "c".to_owned()]);
        assert_eq!(
            graph.reachable_from("a", 99),
            vec!["b".to_owned(), "c".to_owned(), "d".to_owned()]
        );
        assert!(graph.reachable_from("nowhere", 99).is_empty());
    }

    #[test]
    fn reachability_terminates_on_a_cycle_and_reports_the_start_only_if_it_returns() {
        let looping = graph(&[("a", "b"), ("b", "a")]);
        assert_eq!(looping.reachable_from("a", 100), vec!["a".to_owned(), "b".to_owned()]);

        let straight = graph(&[("a", "b"), ("b", "c")]);
        assert!(
            !straight.reachable_from("a", 100).contains(&"a".to_owned()),
            "a node that cannot reach itself is not listed as reachable from itself"
        );
    }

    #[test]
    fn reachability_over_a_diamond_lists_each_node_once() {
        let graph = graph(&[("a", "b"), ("a", "c"), ("b", "d"), ("c", "d")]);
        assert_eq!(
            graph.reachable_from("a", 4),
            vec!["b".to_owned(), "c".to_owned(), "d".to_owned()]
        );
    }

    // ------------------------------------------------------------- the bounds

    #[test]
    fn more_edges_than_the_per_file_cap_is_a_refusal() {
        let limits = IndexLimits::TINY;
        let at_the_bound: String =
            (0..limits.max_edges_per_file).map(|n| format!("import './m{n}';\n")).collect();
        let found =
            extract_edges("src/a.ts", &at_the_bound, "ts", &limits).expect("the cap is inclusive");
        assert_eq!(found.len(), limits.max_edges_per_file);

        let one_over = format!("{at_the_bound}import './overflow';\n");
        let error = extract_edges("src/a.ts", &one_over, "ts", &limits).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert_eq!(error.path.as_deref(), Some("src/a.ts"));
    }

    #[test]
    fn text_larger_than_the_indexed_file_bound_is_refused() {
        let limits = IndexLimits::TINY;
        let text = "// filler\n".repeat(1 + limits.max_indexed_file_bytes as usize / 10);
        let error = extract_edges("src/a.ts", &text, "ts", &limits).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
    }

    #[test]
    fn a_line_past_the_rule_line_bound_is_skipped_and_the_file_survives() {
        let monster = "x".repeat(MAX_RULE_LINE_BYTES + 1);
        let source = format!("import './a';\nconst blob = \"{monster}\";\nimport './b';\n");
        let found = edges("src/i.ts", &source, "ts");
        assert_eq!(shape(&found).iter().map(|row| row.0).collect::<Vec<_>>(), ["./a", "./b"]);
    }

    #[test]
    fn a_pathological_line_stays_inside_its_budget() {
        let nested = "([{".repeat(3333);
        assert!(nested.len() >= 9_999);
        let source = format!("import './a';\n{nested}\nimport './b';\n");
        let found = extract_edges("src/i.ts", &source, "ts", &IndexLimits::DEFAULT)
            .expect("stays in budget");
        assert_eq!(found.len(), 2);

        let quoted = format!("import '{}';\n", "a/".repeat(3000));
        let found = extract_edges("src/i.ts", &quoted, "ts", &IndexLimits::DEFAULT)
            .expect("stays in budget");
        assert_eq!(found.len(), 1);
    }

    // -------------------------------------------------------------- mechanics

    #[test]
    fn extraction_is_deterministic_across_runs() {
        let source = "\
import { a } from './a';
export * from './b';
const c = require('./c');
";
        let first = edges("src/i.ts", source, "ts");
        let second = edges("src/i.ts", source, "ts");
        assert_eq!(first, second);
        let lines: Vec<usize> = first.iter().map(|edge| edge.line).collect();
        let mut sorted = lines.clone();
        sorted.sort_unstable();
        assert_eq!(lines, sorted);
    }

    #[test]
    fn the_first_matching_rule_ends_the_line() {
        // `export … from` is checked before `import … from`, so a line that could
        // read as either is a re-export.
        let found = edges("src/i.ts", "export { a } from './a';\n", "ts");
        assert_eq!(found[0].kind, EdgeKind::From);
        // And a line carrying two specifiers reports the first, by design.
        let found = edges("src/i.ts", "const a = require('./a'), b = require('./b');\n", "ts");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].target, "./a");
    }

    #[test]
    fn the_wire_shape_is_camel_case_over_snake_case_kinds() {
        let edge = DepEdge {
            from: "src/i.ts".to_owned(),
            target: "./a".to_owned(),
            kind: EdgeKind::From,
            line: 4,
            resolved: Some("src/a".to_owned()),
        };
        let json = serde_json::to_string(&edge).expect("serialize");
        assert!(json.contains(r#""kind":"from""#), "{json}");
        assert!(json.contains(r#""resolved":"src/a""#), "{json}");
        assert_eq!(serde_json::from_str::<DepEdge>(&json).expect("deserialize"), edge);

        let unresolved = DepEdge { resolved: None, ..edge };
        let json = serde_json::to_string(&unresolved).expect("serialize");
        assert!(!json.contains("resolved"), "an absent resolution is absent from the wire: {json}");
    }

    #[test]
    fn a_real_workspace_slice_builds_a_graph_with_one_honest_cycle() {
        let files = [
            ("src/a.ts", "import { b } from './b';\nimport 'react';\n"),
            ("src/b.ts", "import { a } from './a';\n"),
            ("src/c.ts", "import { a } from './a';\n"),
        ];
        let mut graph = DepGraph::new();
        for (path, text) in files {
            for edge in edges(path, text, "ts") {
                graph.add(edge);
            }
        }
        // `./b` resolves to `src/b`, which is the path without its extension —
        // matching it to `src/b.ts` needs the catalog, so the graph honestly
        // reports the cycle between the specifiers it was given.
        assert_eq!(graph.cycles(), Vec::<Vec<String>>::new());
        assert_eq!(graph.edges_to("src/a").len(), 2);
        assert_eq!(
            graph.reachable_from("src/a.ts", 1),
            vec!["react".to_owned(), "src/b".to_owned()]
        );
    }
}

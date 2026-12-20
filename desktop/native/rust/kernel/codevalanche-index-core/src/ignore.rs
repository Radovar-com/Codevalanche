//! Gitignore-semantics rule sets.
//!
//! The workspace is user content, and most of it is not source. A Codevalanche
//! checkout carries a `node_modules`, a `target`, and a `dist` an order of
//! magnitude larger than everything a human wrote in it, and walking them is
//! the difference between a one-second index and a two-minute one. The
//! repository already says which directories those are, in a syntax its author
//! already knows, so this module reads that syntax instead of inventing a
//! second one nobody maintains.
//!
//! ## The whole semantics: the last matching rule wins
//!
//! Gitignore is not "a set of patterns to exclude". It is an ordered list in
//! which the *last* rule that matches decides, and a rule spelled `!pattern`
//! decides "keep". `*.log` followed by `!keep.log` keeps `keep.log`; the same
//! two lines in the other order do not. That ordering is the entire semantics,
//! so it is encoded literally: [`IgnoreRules::evaluate`] scans the rules from
//! the back and returns on the first hit, which is the same answer as scanning
//! forward and remembering the last one, without the bookkeeping that could
//! silently drift.
//!
//! ## A file under an ignored directory stays ignored
//!
//! Git prunes at the directory, and so does this: if any ancestor directory of
//! a path is ignored, the path is ignored and no later negation re-includes it.
//! Git documents the same limitation, and it is the reason `!*.md` in a root
//! `.gitignore` does not drag forty thousand `node_modules` readmes into the
//! index. The workaround git recommends works here too: ignore `build/*`
//! rather than `build/`, and `!build/keep.txt` is then free to re-include.
//!
//! A walker that prunes ignored directories as it descends never needs the
//! ancestor pass, and pays for it anyway at `O(depth)` extra rule scans; a
//! consumer filtering a flat list of paths — a grep, a catalog query — needs it
//! and would otherwise be told `node_modules/react/index.js` is not ignored.
//! Correct for both beats cheap for one.
//!
//! ## Translation into the text kernel's glob dialect
//!
//! Matching is [`codevalanche_text_core::search::compile_glob`], because a matcher
//! written here would be a second backtracking glob engine in the same process
//! and the point of that crate is that its matcher cannot be made to hang. The
//! two syntaxes are close but not equal, so every line is translated, and the
//! translation is spelled out here because a silent mistranslation hides files
//! from the index rather than failing:
//!
//! | gitignore | becomes | why |
//! |---|---|---|
//! | blank line, `#comment` | no rule | `Ok(None)`, not an error |
//! | `!p` | negation, pattern `p` | re-include |
//! | leading `\!`, `\#` | literal `!`, `#` | the escape git defines |
//! | trailing spaces | dropped unless `\ ` | git's `trim_trailing_spaces` |
//! | trailing `/` | directory-only, slash dropped | |
//! | leading `/`, or any inner `/` | anchored to the rule's base | |
//! | no `/` at all | `base/**/p` | matches at any depth |
//! | `**/p`, `p/**`, `a/**/b` | passed through | the dialect's three legal spots |
//! | `*`, `?`, `[a-z]`, `[!a-z]` | passed through | identical meaning |
//! | `{`, `}`, `,` | escaped | literals in gitignore, alternation in the dialect |
//! | the base itself | fully escaped | a directory may be named `app[dev]` |
//!
//! Two dialect options are not defaults and are chosen deliberately.
//! `allow_leading_dot` is **on**: git's matcher has no hidden-file rule, and
//! inheriting the POSIX one would leave `.env` and `.git` visible to a `*` the
//! author wrote to sweep everything. `case_insensitive` is **off**: git's
//! default is case-sensitive, and folding case here would make `Makefile` and
//! `makefile` the same file to the index on a host where they are not.
//!
//! ## What is refused rather than approximated
//!
//! * `**` that is not a whole path segment (`a**b`). Git quietly downgrades it
//!   to `a*b`; the dialect cannot express the difference at all. Refusing hands
//!   the typo back to the author instead of silently matching something else.
//! * POSIX classes (`[[:alpha:]]`). The dialect has no such construct and would
//!   read the characters `[`, `:`, `a`… as a plain set — a rule that matches
//!   more than what was written, which hides files.
//! * An unclosed `[`, a lone trailing `\`, a backwards range `[z-a]`, and a
//!   line that is empty once `!` and `/` are removed.
//!
//! Every one of those is [`IndexErrorCode::MalformedRule`], carrying the line
//! that caused it.

use codevalanche_text_core::search::{compile_glob, Glob, GlobOptions};
use codevalanche_text_core::{TextErrorCode, TextLimits};
use serde::{Deserialize, Serialize};

use crate::error::{IndexError, IndexErrorCode, IndexResult};
use crate::generated_dir::is_within_generated_directory;
use crate::limits::IndexLimits;

/// The built-in ignore floor.
///
/// A DEFAULT, not a policy this crate owns: it exists so that indexing a
/// freshly cloned workspace that has no `.gitignore` yet is still fast, and the
/// caller is expected to be able to replace it wholesale — someone whose
/// product *is* a `dist/` tree must be allowed to index `dist/`.
///
/// Every entry is directory-only. A source file named `build` is a file a human
/// wrote, and hiding it because a build directory shares the name would be the
/// exact failure this crate is supposed to prevent.
pub const DEFAULT_IGNORES: &[&str] = &[
    ".git/",
    "node_modules/",
    "target/",
    "dist/",
    ".next/",
    "out/",
    "build/",
    "coverage/",
    ".turbo/",
    ".venv/",
    "__pycache__/",
];

/// Paths whose CONTENT must never leave this machine through an index answer.
///
/// The rules live in [`crate::credential_policy`], which is a direct port of
/// the product authority `isCodevalancheWorkspaceCredentialOrInternalPath`. An
/// earlier version of this module carried its own glob list here and said in
/// this very comment that a copy would drift -- and it had already drifted:
/// case-sensitively compiled, and missing `.git`, `.creator`, `.codex-run`,
/// `.azure`, four credential file names, all five multi-segment paths and the
/// `secret.json` file form. Being deliberately weaker than the authority did
/// not prevent the drift, it just made it invisible.
///
/// The answer is a port pinned to a shared corpus that both languages check
/// against the same checked-in verdicts, so a change on either side turns red.
///
/// It is applied unconditionally, ahead of every caller rule, and a negation
/// cannot re-include a path it matched. That asymmetry is deliberate: every
/// other rule in this module is overridable, and this one is not, because the
/// cost of being wrong is a private key in a search result rather than a slow
/// walk.
pub use crate::credential_policy::{credential_or_internal_rule, CredentialRule};

/// The glob dialect settings every ignore rule compiles under. See the module
/// docs for why the two non-default fields are what they are.
const GLOB_OPTIONS: GlobOptions =
    GlobOptions { case_insensitive: false, allow_leading_dot: true, separator: '/' };

/// What a rule set says about one path.
///
/// Three outcomes, not a `bool`, because the caller that has to explain itself
/// — "why is my file not in the index?" — needs the rule text, and because
/// "no rule mentioned this" is genuinely different from "a rule said keep it".
/// A caller layering rule sets can act on that difference; one that only wants
/// the answer calls [`IgnoreRules::is_ignored`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "verdict", rename_all = "camelCase")]
pub enum IgnoreVerdict {
    /// A rule excluded the path. `rule` is the line that did it, prefixed with
    /// its base when it came from a nested rule file, so a user staring at four
    /// `.gitignore` files learns which one fired.
    Ignored { rule: String },
    /// A `!` rule re-included the path, and it was the last one to match.
    Included { rule: String },
    /// No rule mentioned this path.
    Unmatched,
}

/// One gitignore line, parsed and compiled.
///
/// Compilation happens once at parse time because the interesting caller
/// matches one rule against every path in a workspace; a rule that could fail
/// at match time would turn a typo in a `.gitignore` into a walk that dies
/// halfway through a tree.
#[derive(Debug, Clone)]
pub struct IgnoreRule {
    source: String,
    base: String,
    glob: Glob,
    negated: bool,
    dir_only: bool,
}

impl IgnoreRule {
    /// Parses one line, scoped to the directory `base` its rule file sits in.
    ///
    /// `base` is workspace-relative and forward-slash separated, empty for the
    /// workspace root — the same spelling [`crate::FileEntry::path`] uses,
    /// because a rule and the paths it judges have to be in the same coordinate
    /// system. A `base` containing a backslash is refused: on Windows that is a
    /// native path handed in by mistake, and accepting it would produce a rule
    /// that silently matches nothing.
    ///
    /// Returns `Ok(None)` for a blank line or a comment. Those are not errors;
    /// they are most of a real `.gitignore`.
    pub fn parse(line: &str, base: &str) -> IndexResult<Option<Self>> {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let source = trim_trailing_spaces(line);
        if source.is_empty() || source.starts_with('#') {
            return Ok(None);
        }

        let base = prepare_base(base)?;
        let (negated, body) = if let Some(rest) = source.strip_prefix('!') {
            (true, rest)
        } else if source.starts_with("\\!") || source.starts_with("\\#") {
            // The escape only exists to protect these two at the start of a
            // line; past the backslash the rest is an ordinary pattern.
            (false, &source[1..])
        } else {
            (false, source)
        };

        let (dir_only, body) = match body.strip_suffix('/') {
            Some(rest) => (true, rest),
            None => (false, body),
        };
        // Git: a separator at the start or in the middle anchors the rule to
        // the rule file's own directory; a separator only at the end (already
        // removed above) leaves it free to match at any depth.
        let anchored = body.contains('/');
        let body = body.strip_prefix('/').unwrap_or(body);
        if body.is_empty() {
            return Err(IndexError::malformed_rule(format!(
                "ignore rule `{source}` has no pattern left once `!` and `/` are removed"
            )));
        }

        let translated = translate(body, source)?;
        let pattern = match (base.escaped.is_empty(), anchored) {
            (true, true) => translated,
            (true, false) => format!("**/{translated}"),
            (false, true) => format!("{}/{translated}", base.escaped),
            (false, false) => format!("{}/**/{translated}", base.escaped),
        };

        let glob =
            compile_glob(&pattern, &GLOB_OPTIONS, &TextLimits::DEFAULT).map_err(|error| {
                if error.code == TextErrorCode::MalformedPattern {
                    IndexError::malformed_rule(format!(
                        "ignore rule `{source}` does not compile: {}",
                        error.detail
                    ))
                } else {
                    IndexError::from_text(&error, None)
                }
            })?;

        Ok(Some(Self { source: source.to_owned(), base: base.plain, glob, negated, dir_only }))
    }

    /// The line as the author wrote it, `!` and trailing `/` included.
    ///
    /// The source text, not the compiled glob: a diagnostic that showed the
    /// user `**/node_modules` when they typed `node_modules/` makes them hunt
    /// for a line that does not exist in their file.
    pub fn pattern(&self) -> &str {
        &self.source
    }

    /// True for a `!` rule, which re-includes rather than excludes.
    pub fn is_negation(&self) -> bool {
        self.negated
    }

    /// True for a rule written with a trailing `/`, which matches directories
    /// only. `build/` must not hide a source file named `build`.
    pub fn dir_only(&self) -> bool {
        self.dir_only
    }

    /// Whether this single rule matches, ignoring every other rule.
    fn matches(&self, path: &str, is_dir: bool) -> bool {
        if self.dir_only && !is_dir {
            return false;
        }
        self.glob.is_match(path)
    }

    /// How this rule names itself in a verdict: bare at the workspace root,
    /// `base:pattern` when it came from a nested rule file, because the same
    /// `dist/` line in two `.gitignore` files is two different rules.
    fn label(&self) -> String {
        if self.base.is_empty() {
            self.source.clone()
        } else {
            format!("{}:{}", self.base, self.source)
        }
    }
}

/// An ordered set of ignore rules.
///
/// Ordered, and a `Vec`, because order *is* the semantics — the last match
/// wins. Deduplicating or sorting the rules, however tempting for a set with
/// four copies of `*.log`, would change the answer.
#[derive(Debug, Clone)]
pub struct IgnoreRules {
    rules: Vec<IgnoreRule>,
    max_rules: usize,
}

impl IgnoreRules {
    /// An empty set, which ignores nothing.
    ///
    /// Carries [`IndexLimits::DEFAULT`]'s rule cap, since there is no parse to
    /// take one from; [`IgnoreRules::extend`] tightens it to whatever the set
    /// being merged in was parsed under.
    pub fn empty() -> Self {
        Self { rules: Vec::new(), max_rules: IndexLimits::DEFAULT.max_ignore_rules }
    }

    /// Parses the whole text of one rule file, scoped to directory `base`.
    ///
    /// Lines are kept in file order, blank lines and comments dropped, and the
    /// first malformed line refuses the whole file. Half-applying a
    /// `.gitignore` is worse than rejecting it: the caller would index a tree
    /// filtered by rules the author cannot see the shape of.
    pub fn parse(text: &str, base: &str, limits: &IndexLimits) -> IndexResult<Self> {
        let mut rules: Vec<IgnoreRule> = Vec::new();
        for line in text.lines() {
            let Some(rule) = IgnoreRule::parse(line, base)? else {
                continue;
            };
            if rules.len() >= limits.max_ignore_rules {
                return Err(IndexError::limit_exceeded(format!(
                    "ignore rule set exceeds {} rules",
                    limits.max_ignore_rules
                )));
            }
            rules.push(rule);
        }
        Ok(Self { rules, max_rules: limits.max_ignore_rules })
    }

    /// Appends `other` after the rules already here.
    ///
    /// Append, never merge: the caller must add rule files in the order git
    /// consults them — the workspace root first, then each nested directory —
    /// because a deeper `!keep.log` can only override a shallower `*.log` if it
    /// lands after it.
    ///
    /// The surviving cap is the tighter of the two. A set parsed under a small
    /// envelope must not have that envelope laundered by being merged into a
    /// roomier one.
    pub fn extend(&mut self, other: IgnoreRules) -> IndexResult<()> {
        let cap = self.max_rules.min(other.max_rules);
        let total = self.rules.len() + other.rules.len();
        if total > cap {
            return Err(IndexError::limit_exceeded(format!(
                "merged ignore rule set would hold {total} rules, limit is {cap}"
            )));
        }
        self.max_rules = cap;
        self.rules.extend(other.rules);
        Ok(())
    }

    /// How many rules are in the set. Rule count is the per-path cost of
    /// [`IgnoreRules::evaluate`], so a caller budgeting a walk needs it.
    pub fn len(&self) -> usize {
        self.rules.len()
    }

    /// True when no rule would ever match.
    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// Judges one workspace-relative, forward-slash path.
    ///
    /// `is_dir` is a parameter rather than something guessed from the text
    /// because a directory-only rule cannot be decided from a path alone, and
    /// guessing "no extension means directory" would hide every extensionless
    /// script in the tree.
    ///
    /// Order of work: the path's own rules first — if they ignore it, that is
    /// the answer and it names the most specific rule — then its ancestor
    /// directories, shallowest first, because an ignored directory takes its
    /// whole subtree with it and no negation escapes.
    pub fn evaluate(&self, path: &str, is_dir: bool) -> IgnoreVerdict {
        let path = normalize_path(path);
        // The floor runs first and no later rule can undo it. Everything below
        // this line is overridable; this is not.
        if let Some(rule) = credential_or_internal_rule(path) {
            return IgnoreVerdict::Ignored { rule: format!("sensitive-floor:{}", rule.as_str()) };
        }
        let own = self.direct_verdict(path, is_dir);
        if matches!(own, IgnoreVerdict::Ignored { .. }) {
            return own;
        }
        for (offset, ch) in path.char_indices() {
            if ch != '/' {
                continue;
            }
            let ancestor = self.direct_verdict(&path[..offset], true);
            if matches!(ancestor, IgnoreVerdict::Ignored { .. }) {
                return ancestor;
            }
        }
        if matches!(own, IgnoreVerdict::Unmatched) && is_within_generated_directory(path, is_dir) {
            // The generated-artifact DEFAULT, consulted only when no rule spoke.
            //
            // Below the user's rules, deliberately: unlike the credential floor
            // this is overridable, because someone whose product is a `dist/`
            // tree must be able to index `dist/`, and nothing here is a secret.
            // Above nothing, because a walk with no rules at all should still
            // skip `node_modules`.
            return IgnoreVerdict::Ignored { rule: "generated-default".to_owned() };
        }
        own
    }

    /// The answer without the ancestor rule, for the path exactly as given.
    fn direct_verdict(&self, path: &str, is_dir: bool) -> IgnoreVerdict {
        // Back to front: the first hit going backwards is the last hit going
        // forwards, which is the rule gitignore says decides.
        for rule in self.rules.iter().rev() {
            if rule.matches(path, is_dir) {
                let rule_text = rule.label();
                return if rule.negated {
                    IgnoreVerdict::Included { rule: rule_text }
                } else {
                    IgnoreVerdict::Ignored { rule: rule_text }
                };
            }
        }
        IgnoreVerdict::Unmatched
    }

    /// The verdict reduced to the question a walker actually asks.
    pub fn is_ignored(&self, path: &str, is_dir: bool) -> bool {
        matches!(self.evaluate(path, is_dir), IgnoreVerdict::Ignored { .. })
    }
}

/// A rule's base directory in both spellings: as written, for diagnostics, and
/// glob-escaped, for building the pattern.
struct PreparedBase {
    plain: String,
    escaped: String,
}

/// Normalizes and escapes the directory a rule file was found in.
fn prepare_base(base: &str) -> IndexResult<PreparedBase> {
    if base.contains('\\') {
        return Err(IndexError::new(
            IndexErrorCode::PathInvalid,
            "ignore rule base must be workspace-relative with forward slashes",
        )
        .with_path(base));
    }
    let trimmed = base.strip_prefix("./").unwrap_or(base).trim_matches('/');
    if trimmed.is_empty() || trimmed == "." {
        return Ok(PreparedBase { plain: String::new(), escaped: String::new() });
    }
    Ok(PreparedBase { plain: trimmed.to_owned(), escaped: escape_literal(trimmed) })
}

/// Strips the spellings of a relative path that mean the same thing, so a
/// caller who writes `./src/main.rs` or `src/` gets the answer they meant
/// rather than a silent miss.
fn normalize_path(path: &str) -> &str {
    path.strip_prefix("./").unwrap_or(path).trim_start_matches('/').trim_end_matches('/')
}

/// Escapes every character the glob dialect would read as syntax, for text that
/// is a literal name — a directory really can be called `app[dev]`.
fn escape_literal(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if matches!(ch, '*' | '?' | '[' | ']' | '{' | '}' | ',' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Git's trailing-space rule, reproduced exactly: spaces at the end of a line
/// are formatting, not pattern, unless a backslash protects them.
///
/// A forward scan, like git's, because scanning backwards cannot tell `foo\ `
/// (one deliberate trailing space) from `foo\\ ` (an escaped backslash and then
/// a strippable space).
fn trim_trailing_spaces(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut last_space: Option<usize> = None;
    let mut index = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b' ' => {
                if last_space.is_none() {
                    last_space = Some(index);
                }
                index += 1;
            }
            // Skipping two bytes can land inside a multi-byte character, whose
            // continuation byte falls to the arm below and simply advances one.
            b'\\' => {
                last_space = None;
                index += 2;
            }
            _ => {
                last_space = None;
                index += 1;
            }
        }
    }
    match last_space {
        Some(at) => &line[..at],
        None => line,
    }
}

/// Rewrites one gitignore pattern body into the glob dialect.
///
/// `source` is only carried for the error message; a refusal that does not
/// quote the offending line makes the author search a hundred-line file.
fn translate(body: &str, source: &str) -> IndexResult<String> {
    let chars: Vec<char> = body.chars().collect();
    let mut out = String::with_capacity(body.len() + 4);
    let mut index = 0usize;
    while index < chars.len() {
        match chars[index] {
            '\\' => {
                let Some(&escaped) = chars.get(index + 1) else {
                    return Err(IndexError::malformed_rule(format!(
                        "ignore rule `{source}` ends with a lone `\\`; write `\\\\` for a \
                         literal backslash"
                    )));
                };
                out.push('\\');
                out.push(escaped);
                index += 2;
            }
            '*' => {
                let mut run = 0usize;
                while chars.get(index + run) == Some(&'*') {
                    run += 1;
                }
                if run >= 2 {
                    let opens_segment = index == 0 || chars[index - 1] == '/';
                    let closes_segment = matches!(chars.get(index + run), None | Some('/'));
                    if !opens_segment || !closes_segment {
                        return Err(IndexError::malformed_rule(format!(
                            "ignore rule `{source}` uses `**` inside a path segment; git would \
                             quietly treat it as a single `*`, so write that if it is what you \
                             meant"
                        )));
                    }
                    // A run of three or more means the same as two, as in git.
                    out.push_str("**");
                } else {
                    out.push('*');
                }
                index += run;
            }
            '[' => index = translate_class(&chars, index, source, &mut out)?,
            // Literals in gitignore, alternation syntax in the target dialect.
            ch @ ('{' | '}' | ',') => {
                out.push('\\');
                out.push(ch);
                index += 1;
            }
            ch => {
                out.push(ch);
                index += 1;
            }
        }
    }
    Ok(out)
}

/// Copies a `[...]` bracket expression across, returning the index just past
/// the closing `]`.
///
/// The two dialects agree on bracket expressions except for POSIX classes,
/// which is why this exists at all: it is the one place a character-for-
/// character copy would change what a rule means.
fn translate_class(
    chars: &[char],
    open: usize,
    source: &str,
    out: &mut String,
) -> IndexResult<usize> {
    let unclosed =
        || IndexError::malformed_rule(format!("ignore rule `{source}` has an unclosed `[`"));
    out.push('[');
    let mut index = open + 1;
    if matches!(chars.get(index), Some('!') | Some('^')) {
        out.push(chars[index]);
        index += 1;
    }
    // POSIX says a `]` in the first position is a member, not the close, and
    // both dialects follow it; it is the only way to put `]` in a set.
    let mut first = true;
    loop {
        let Some(&ch) = chars.get(index) else {
            return Err(unclosed());
        };
        if ch == ']' && !first {
            out.push(']');
            return Ok(index + 1);
        }
        first = false;
        match ch {
            '\\' => {
                let Some(&escaped) = chars.get(index + 1) else {
                    return Err(unclosed());
                };
                out.push('\\');
                out.push(escaped);
                index += 2;
            }
            '[' if chars.get(index + 1) == Some(&':') => {
                return Err(IndexError::malformed_rule(format!(
                    "ignore rule `{source}` uses a POSIX character class; this matcher has none, \
                     and reading it as a plain set would match more than you wrote"
                )));
            }
            _ => {
                out.push(ch);
                index += 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {

    // -- the sensitive floor ------------------------------------------------

    #[test]
    fn the_floor_hides_credential_material_even_with_no_rules_at_all() {
        // The failure this closes: as first wired, a Rust grep over a workspace
        // would read and return lines from .env and private keys, because the
        // TypeScript predicate that gates the incumbent tree reader was never
        // ported. An empty rule set must still refuse these.
        let empty = IgnoreRules::empty();
        for path in [
            ".env",
            "app/.env.local",
            "deploy/prod.pem",
            "certs/server.key",
            "keys/id_rsa",
            "infra/terraform.tfstate",
            ".npmrc",
            "home/.ssh/config",
            "home/.aws/credentials",
            "secrets/token.txt",
            "a/b/credentials/x.json",
        ] {
            assert!(empty.is_ignored(path, false), "floor let {path} through");
        }

        // Tightened when the floor became a port of the authority: `.git`
        // carries `config`, whose `insteadOf` rewrites embed credentials in a
        // URL, and the glob floor did not mention it at all.
        for path in [".git/config", "nested/.git/config", ".creator/state.json"] {
            assert!(empty.is_ignored(path, false), "floor let {path} through");
        }

        // RELAXED in the same change, and deliberately so: the authority reads
        // public keys. `**/id_ed25519*` swept up `.pub` alongside the private
        // half, which is stricter than the product and therefore also a
        // divergence -- a Rust-backed search that silently returns fewer
        // results than the TypeScript one is its own kind of wrong answer.
        for path in ["keys/id_ed25519.pub", "keys/id_rsa.pub"] {
            assert!(!empty.is_ignored(path, false), "floor hid the public key {path}");
        }
    }

    #[test]
    fn a_negation_cannot_re_include_what_the_floor_hid() {
        // Every other rule in this module is overridable. This one is not, and
        // the asymmetry is the point: a caller that writes `!.env` to debug
        // something must not be able to put a secret into a search result.
        let set = rules(
            "!.env
!**/*.pem
!secrets/**",
        );
        assert!(set.is_ignored(".env", false));
        assert!(set.is_ignored("deploy/prod.pem", false));
        assert!(set.is_ignored("secrets/token.txt", false));
        match set.evaluate(".env", false) {
            IgnoreVerdict::Ignored { rule } => {
                assert!(rule.starts_with("sensitive-floor:"), "{rule}");
            }
            other => panic!("expected a floor refusal, got {other:?}"),
        }
    }

    #[test]
    fn the_floor_does_not_hide_ordinary_source() {
        // A floor that swallowed real files would be discovered as missing
        // search results, which is a slower and more confusing failure than a
        // secret leaking. These are the near-misses worth pinning.
        let empty = IgnoreRules::empty();
        for path in [
            "src/env.ts",
            "src/environment/config.ts",
            "docs/keyboard.md",
            "lib/keys.ts",
            "app/credentialsForm.tsx",
            "src/secretsManager.test.ts",
            "pemberton.md",
        ] {
            assert!(!empty.is_ignored(path, false), "floor wrongly hid {path}");
        }
    }

    use super::*;

    fn rules(text: &str) -> IgnoreRules {
        IgnoreRules::parse(text, "", &IndexLimits::DEFAULT).expect("rule set parses")
    }

    fn refusal(text: &str) -> IndexError {
        IgnoreRules::parse(text, "", &IndexLimits::DEFAULT).expect_err("rule set is refused")
    }

    /// `(pattern, path, is_dir, ignored)`, drawn from the behaviour git's own
    /// documentation describes.
    const TABLE: &[(&str, &str, bool, bool)] = &[
        // Unanchored: no separator means any depth.
        ("*.log", "a.log", false, true),
        ("*.log", "src/a.log", false, true),
        ("*.log", "src/deep/nested/x.log", false, true),
        ("*.log", "a.log.txt", false, false),
        ("*.log", ".log", false, true),
        ("*.log", "logs", true, false),
        ("*.txt", "a/b/c.txt", false, true),
        ("out", "layout", false, false),
        ("out", "out", true, true),
        ("out", "a/b/out", false, true),
        // Anchored by a leading slash.
        ("/*.log", "a.log", false, true),
        ("/*.log", "src/a.log", false, false),
        ("/build", "build", true, true),
        ("/build", "src/build", true, false),
        ("/build", "build/main.o", false, true),
        // Anchored by an inner slash.
        ("doc/frotz", "doc/frotz", true, true),
        ("doc/frotz", "a/doc/frotz", true, false),
        ("doc/frotz/", "doc/frotz", true, true),
        ("doc/frotz/", "doc/frotz", false, false),
        ("a/*", "a/b", false, true),
        ("a/*", "b/c", false, false),
        ("a/*.txt", "a/b/c.txt", false, false),
        ("a*b", "a/b", false, false),
        // Directory-only rules.
        ("build/", "build", true, true),
        ("build/", "build", false, false),
        ("build/", "src/build", true, true),
        ("build/", "build/out.js", false, true),
        ("build/", "src/build/deep/out.js", false, true),
        ("build", "build", false, true),
        ("build", "build", true, true),
        // `**` leading.
        ("**/foo", "foo", false, true),
        ("**/foo", "a/foo", false, true),
        ("**/foo", "a/b/foo", false, true),
        ("**/foo", "afoo", false, false),
        ("**/foo/bar", "foo/bar", false, true),
        ("**/foo/bar", "x/foo/bar", false, true),
        ("**/foo/bar", "x/bar", false, false),
        // `**` trailing.
        ("abc/**", "abc/x", false, true),
        ("abc/**", "abc/x/y", false, true),
        ("abc/**", "abc", true, false),
        ("abc/**", "xabc/y", false, false),
        // `**` in the middle.
        ("a/**/b", "a/b", false, true),
        ("a/**/b", "a/x/b", false, true),
        ("a/**/b", "a/x/y/b", false, true),
        ("a/**/b", "a/xb", false, false),
        ("a/**/b", "b", false, false),
        ("src/**/*.rs", "src/c.rs", false, true),
        ("src/**/*.rs", "src/a/b/c.rs", false, true),
        ("src/**/*.rs", "other/c.rs", false, false),
        // Wildcards and classes.
        ("?.txt", "a.txt", false, true),
        ("?.txt", ".txt", false, false),
        ("?.txt", "ab.txt", false, false),
        ("?env", ".env", false, true),
        ("[abc].txt", "b.txt", false, true),
        ("[abc].txt", "d.txt", false, false),
        ("[a-c].txt", "c.txt", false, true),
        ("[!a-c].txt", "d.txt", false, true),
        ("[!a-c].txt", "a.txt", false, false),
        ("[]].txt", "].txt", false, true),
        // Dotfiles are ordinary files to git's matcher.
        ("*", ".git", true, true),
        ("*", "src/.env", false, true),
        (".env", ".env", false, true),
        ("tmp/*", "tmp/.cache", false, true),
        // Escapes.
        ("\\!important.txt", "!important.txt", false, true),
        ("\\!important.txt", "important.txt", false, false),
        ("\\#note", "#note", false, true),
        ("foo\\*bar", "foo*bar", false, true),
        ("foo\\*bar", "fooXbar", false, false),
        ("\\[x\\]", "[x]", false, true),
        ("foo   ", "foo", false, true),
        ("foo\\ ", "foo ", false, true),
        ("foo\\ ", "foo", false, false),
        // Braces are literal text in gitignore, not alternation.
        ("{a,b}.txt", "{a,b}.txt", false, true),
        ("{a,b}.txt", "a.txt", false, false),
        ("a,b", "a,b", false, true),
        // A lone negation excludes nothing.
        ("!*.log", "a.log", false, false),
        // Unicode paths.
        ("café/", "café", true, true),
        ("café/", "café/naïve.txt", false, true),
        ("*.日本", "テスト.日本", false, true),
        ("naïve.txt", "dir/naïve.txt", false, true),
        ("🚀/", "🚀", true, true),
        ("*.md", "документ.md", false, true),
        ("Ünïcödé/*.rs", "Ünïcödé/mod.rs", false, true),
    ];

    #[test]
    fn the_table_of_gitignore_behaviour_holds() {
        assert!(TABLE.len() >= 60, "the table is the evidence; keep it broad");
        for &(pattern, path, is_dir, expected) in TABLE {
            let set = rules(pattern);
            let verdict = set.evaluate(path, is_dir);
            assert_eq!(
                set.is_ignored(path, is_dir),
                expected,
                "pattern `{pattern}` against `{path}` (is_dir={is_dir}) gave {verdict:?}"
            );
        }
    }

    #[test]
    fn the_last_matching_rule_wins_and_a_negation_re_includes() {
        let set = rules("*.log\n!keep.log\n");
        assert!(set.is_ignored("a.log", false));
        assert!(!set.is_ignored("keep.log", false));
        assert_eq!(
            set.evaluate("keep.log", false),
            IgnoreVerdict::Included { rule: "!keep.log".to_owned() }
        );

        // The same two lines in the other order say the opposite.
        let reversed = rules("!keep.log\n*.log\n");
        assert!(reversed.is_ignored("keep.log", false));
        assert_eq!(
            reversed.evaluate("keep.log", false),
            IgnoreVerdict::Ignored { rule: "*.log".to_owned() }
        );
    }

    #[test]
    fn a_re_include_after_a_broad_ignore_needs_the_directory_left_walkable() {
        // Git's documented limitation: an ignored directory takes its subtree.
        let pruned = rules("build/\n!build/keep.txt\n");
        assert!(pruned.is_ignored("build/keep.txt", false));
        assert_eq!(
            pruned.evaluate("build/keep.txt", false),
            IgnoreVerdict::Ignored { rule: "build/".to_owned() },
            "the parent rule is what fired, and the verdict says so"
        );

        // And git's documented workaround, which must actually work.
        let workaround = rules("build/*\n!build/keep.txt\n");
        assert!(!workaround.is_ignored("build/keep.txt", false));
        assert!(workaround.is_ignored("build/other.txt", false));
    }

    #[test]
    fn an_ignored_ancestor_beats_a_later_negation_at_any_depth() {
        let set = rules("node_modules/\n!*.md\n");
        assert!(set.is_ignored("node_modules/react/README.md", false));
        assert!(!set.is_ignored("docs/README.md", false));
        // A negated ancestor is not a re-include, it just stops mattering.
        let negated_parent = rules("*.md\n!docs\n");
        assert!(negated_parent.is_ignored("docs/guide.md", false));
    }

    #[test]
    fn anchoring_differs_with_and_without_a_leading_slash() {
        let anchored = rules("/TODO");
        assert!(anchored.is_ignored("TODO", false));
        assert!(!anchored.is_ignored("src/TODO", false));

        let floating = rules("TODO");
        assert!(floating.is_ignored("TODO", false));
        assert!(floating.is_ignored("src/nested/TODO", false));

        // An inner separator anchors just as a leading one does.
        let inner = rules("src/TODO");
        assert!(inner.is_ignored("src/TODO", false));
        assert!(!inner.is_ignored("crates/src/TODO", false));
    }

    #[test]
    fn a_nested_rule_file_is_scoped_to_its_own_directory() {
        let set = IgnoreRules::parse("*.log\n/local.txt\n", "packages/app", &IndexLimits::DEFAULT)
            .expect("parses");
        assert!(set.is_ignored("packages/app/a.log", false));
        assert!(set.is_ignored("packages/app/deep/a.log", false));
        assert!(!set.is_ignored("packages/other/a.log", false));
        assert!(set.is_ignored("packages/app/local.txt", false));
        assert!(!set.is_ignored("packages/app/deep/local.txt", false));
        assert_eq!(
            set.evaluate("packages/app/a.log", false),
            IgnoreVerdict::Ignored { rule: "packages/app:*.log".to_owned() },
            "the verdict says which rule file fired"
        );
    }

    #[test]
    fn a_base_named_with_glob_syntax_is_matched_literally() {
        // A real directory can be called `app[dev]`; escaping the base is what
        // keeps that from becoming a character class.
        let set = IgnoreRules::parse("dist/\n", "app[dev]", &IndexLimits::DEFAULT).expect("parses");
        assert!(set.is_ignored("app[dev]/dist", true));
        assert!(!set.is_ignored("appd/dist", true));
        assert!(!set.is_ignored("appe/dist", true));
    }

    #[test]
    fn a_windows_style_base_is_refused_rather_than_matching_nothing() {
        let error = IgnoreRules::parse("*.log\n", "packages\\app", &IndexLimits::DEFAULT)
            .expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::PathInvalid);
        assert_eq!(error.path.as_deref(), Some("packages\\app"));
    }

    #[test]
    fn blank_lines_and_comments_are_skipped_but_escaped_hashes_are_not() {
        let set = rules("# a comment\n\n   \n*.log\n\\#literal\n");
        assert_eq!(set.len(), 2);
        assert!(set.is_ignored("#literal", false));
        assert!(!set.is_ignored("a comment", false));
        assert!(IgnoreRule::parse("", "").expect("ok").is_none());
        assert!(IgnoreRule::parse("# nope", "").expect("ok").is_none());
        assert!(IgnoreRule::parse("    ", "").expect("ok").is_none());
    }

    #[test]
    fn a_rule_reports_what_it_was_written_as() {
        let rule = IgnoreRule::parse("!build/", "").expect("ok").expect("a rule");
        assert_eq!(rule.pattern(), "!build/");
        assert!(rule.is_negation());
        assert!(rule.dir_only());

        let plain = IgnoreRule::parse("*.log", "").expect("ok").expect("a rule");
        assert_eq!(plain.pattern(), "*.log");
        assert!(!plain.is_negation());
        assert!(!plain.dir_only());
    }

    #[test]
    fn crlf_input_does_not_leave_a_carriage_return_in_the_pattern() {
        let set = rules("*.log\r\nbuild/\r\n");
        assert_eq!(set.len(), 2);
        assert!(set.is_ignored("a.log", false));
        assert!(set.is_ignored("build", true));
        let rule = IgnoreRule::parse("*.log\r", "").expect("ok").expect("a rule");
        assert_eq!(rule.pattern(), "*.log");
    }

    #[test]
    fn every_malformed_construct_is_refused_with_its_line() {
        for line in [
            "a**b",
            "**a/b",
            "a/**b",
            "src/[abc",
            "[[:alpha:]].rs",
            "foo\\",
            "!",
            "/",
            "!/",
            "[z-a].rs",
        ] {
            let error = refusal(line);
            assert_eq!(error.code, IndexErrorCode::MalformedRule, "line `{line}`");
            assert!(error.code.is_caller_fixable());
        }
        assert!(refusal("a**b").detail.contains("a**b"), "the refusal quotes the line");
    }

    #[test]
    fn the_three_legal_globstar_positions_are_accepted() {
        for line in ["**/a", "a/**", "a/**/b", "**", "a/***/b"] {
            IgnoreRule::parse(line, "").unwrap_or_else(|error| panic!("`{line}`: {error}"));
        }
        // Three stars mean two, as in git.
        let collapsed = rules("a/***/b");
        assert!(collapsed.is_ignored("a/x/y/b", false));
    }

    #[test]
    fn the_rule_limit_is_enforced_by_parse_and_by_extend() {
        let text = (0..IndexLimits::TINY.max_ignore_rules + 1)
            .map(|index| format!("rule{index}.log"))
            .collect::<Vec<_>>()
            .join("\n");
        let error = IgnoreRules::parse(&text, "", &IndexLimits::TINY).expect_err("over the cap");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);

        // Exactly at the cap is fine.
        let at_cap: Vec<String> =
            (0..IndexLimits::TINY.max_ignore_rules).map(|i| format!("r{i}.log")).collect();
        let mut set = IgnoreRules::parse(&at_cap.join("\n"), "", &IndexLimits::TINY)
            .expect("the cap itself is allowed");
        assert_eq!(set.len(), IndexLimits::TINY.max_ignore_rules);

        // Extending past it is refused, and a tight cap is not laundered by
        // merging into a roomier set.
        let more = IgnoreRules::parse("extra.log", "", &IndexLimits::DEFAULT).expect("parses");
        let error = set.extend(more).expect_err("over the cap");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert_eq!(set.len(), IndexLimits::TINY.max_ignore_rules, "a refusal changes nothing");

        let mut roomy = IgnoreRules::empty();
        roomy.extend(IgnoreRules::parse("a.log", "", &IndexLimits::TINY).expect("parses")).unwrap();
        assert!(
            roomy
                .extend(
                    IgnoreRules::parse(&at_cap.join("\n"), "", &IndexLimits::DEFAULT)
                        .expect("parses")
                )
                .is_err(),
            "the tighter of the two caps survives the merge"
        );
    }

    #[test]
    fn extend_appends_so_later_files_can_override_earlier_ones() {
        let mut set = IgnoreRules::parse("*.log", "", &IndexLimits::DEFAULT).expect("parses");
        assert!(set.is_ignored("keep.log", false));
        set.extend(IgnoreRules::parse("!keep.log", "", &IndexLimits::DEFAULT).expect("parses"))
            .expect("fits");
        assert_eq!(set.len(), 2);
        assert!(!set.is_ignored("keep.log", false));
        assert!(set.is_ignored("other.log", false));
    }

    #[test]
    fn an_empty_set_still_applies_the_two_things_that_are_not_rules() {
        // Renamed from `an_empty_set_ignores_nothing`, which stopped being true
        // on purpose. Two layers sit outside the rule set and survive emptying
        // it: the credential floor, which cannot be overridden at all, and the
        // generated-artifact default, which any rule may override but which
        // applies when none does. A walk of a fresh clone with no ignore file
        // must still skip `node_modules`.
        let set = IgnoreRules::empty();
        assert!(set.is_empty());
        assert_eq!(set.len(), 0);
        assert!(set.is_ignored("node_modules/react/index.js", false));
        assert!(set.is_ignored(".git", true));
        // Everything that is neither is genuinely unmatched.
        assert_eq!(set.evaluate("src/main.rs", false), IgnoreVerdict::Unmatched);
        assert!(!set.is_ignored("src/main.rs", false));
        assert!(!set.is_ignored("", false));
    }

    #[test]
    fn the_default_floor_covers_build_output_without_hiding_source() {
        let set = rules(&DEFAULT_IGNORES.join("\n"));
        assert_eq!(set.len(), DEFAULT_IGNORES.len());
        for path in [
            ".git/config",
            "node_modules/react/index.js",
            "target/debug/codevalanche.exe",
            "desktop/dist/main.js",
            "web/.next/cache/x",
            "out",
            "build",
            "coverage/lcov.info",
            ".turbo/log",
            ".venv/lib/site.py",
            "api/__pycache__/mod.pyc",
        ] {
            let is_dir = !path.contains('.') || path.ends_with("/config");
            assert!(set.is_ignored(path, is_dir), "`{path}` should be under the floor");
        }
        for path in ["src/main.rs", "README.md", ".github/workflows/ci.yml", "outer/x.rs"] {
            assert!(!set.is_ignored(path, false), "`{path}` is source and must survive");
        }
        // Directory-only: a file the author wrote named `build` stays.
        assert!(!set.is_ignored("build", false));
        assert!(!set.is_ignored("scripts/out", false));
    }

    #[test]
    fn the_verdict_serializes_with_its_tag() {
        let ignored = IgnoreVerdict::Ignored { rule: "*.log".to_owned() };
        let json = serde_json::to_string(&ignored).expect("serialize");
        assert_eq!(json, r#"{"verdict":"ignored","rule":"*.log"}"#);
        assert_eq!(serde_json::from_str::<IgnoreVerdict>(&json).expect("round trip"), ignored);

        let included = IgnoreVerdict::Included { rule: "!keep.log".to_owned() };
        assert_eq!(
            serde_json::to_string(&included).expect("serialize"),
            r#"{"verdict":"included","rule":"!keep.log"}"#
        );
        let unmatched = serde_json::to_string(&IgnoreVerdict::Unmatched).expect("serialize");
        assert_eq!(unmatched, r#"{"verdict":"unmatched"}"#);
        assert_eq!(
            serde_json::from_str::<IgnoreVerdict>(&unmatched).expect("round trip"),
            IgnoreVerdict::Unmatched
        );
    }

    #[test]
    fn paths_spelled_with_a_leading_dot_slash_or_a_trailing_slash_get_the_same_answer() {
        let set = rules("build/\n*.log\n");
        assert!(set.is_ignored("./build", true));
        assert!(set.is_ignored("build/", true));
        assert!(set.is_ignored("./src/a.log", false));
        assert!(set.is_ignored("/build/out.js", false));
    }

    #[test]
    fn a_pattern_built_to_blow_up_a_backtracker_still_answers() {
        // The text kernel's matcher is linear by construction; this is the
        // input that makes a naive glob matcher exponential.
        let set = rules("a*a*a*a*a*a*a*a*a*a*b");
        let path = "a".repeat(4096);
        assert!(!set.is_ignored(&path, false));
        assert!(set.is_ignored(&format!("{path}b"), false));
    }

    #[test]
    fn a_deep_path_costs_its_depth_and_terminates() {
        let set = rules("node_modules/\n*.log\n!keep.log\n");
        let deep: String =
            (0..512).map(|i| format!("seg{i}/")).collect::<String>() + "node_modules/x.js";
        assert!(set.is_ignored(&deep, false));
        let clean: String = (0..512).map(|i| format!("seg{i}/")).collect::<String>() + "main.rs";
        assert_eq!(set.evaluate(&clean, false), IgnoreVerdict::Unmatched);
    }

    #[test]
    fn brace_alternation_cannot_be_smuggled_in_to_over_match() {
        // If `{a,b}` were passed through to the glob dialect, this one line
        // would hide the whole source tree.
        // `vendored` rather than `node_modules`: the generated-artifact default
        // hides the latter whatever this rule does, so using it here would make
        // the assertion pass for a reason that has nothing to do with braces.
        let set = rules("{vendored,src}");
        assert!(!set.is_ignored("src", true));
        assert!(!set.is_ignored("src/main.rs", false));
        assert!(!set.is_ignored("vendored", true));
        assert!(set.is_ignored("{vendored,src}", true));
    }

    #[test]
    fn trailing_space_handling_matches_gits_forward_scan() {
        assert_eq!(trim_trailing_spaces("foo   "), "foo");
        assert_eq!(trim_trailing_spaces("foo bar"), "foo bar");
        assert_eq!(trim_trailing_spaces("foo\\ "), "foo\\ ");
        assert_eq!(trim_trailing_spaces("foo\\  "), "foo\\ ");
        assert_eq!(trim_trailing_spaces("   "), "");
        assert_eq!(trim_trailing_spaces("café  "), "café");
        assert_eq!(trim_trailing_spaces("caf\\é "), "caf\\é");
        assert_eq!(trim_trailing_spaces("foo \\"), "foo \\");
    }
}

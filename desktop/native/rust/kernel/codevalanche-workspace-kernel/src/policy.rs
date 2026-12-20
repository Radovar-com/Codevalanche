//! Path policy as versioned data.
//!
//! This module is the boundary the whole architecture rests on. Codevalanche's rules
//! about which paths an agent may write — secrets, lockfiles, internal state,
//! knowledge roots, CI configuration — are *product policy*. They change when
//! the product changes, they are argued about in review, and they belong to
//! TypeScript. What does not change is the machinery that evaluates them:
//! ordered rules, glob matching, first-match-wins, an explicit default, and a
//! reason string that survives all the way to the user.
//!
//! So the rules arrive here as data, get evaluated here, and are never
//! duplicated here. If you find yourself about to write `if path.starts_with(
//! ".env")` in this file, stop: that string belongs in the policy document the
//! cockpit ships, not in the kernel that enforces it. A kernel carrying its own
//! copy of the list drifts from the product the first time only one is edited,
//! and the drift is invisible until it lets a write through.

use serde::{Deserialize, Serialize};

use codevalanche_text_core::search::glob::{compile_glob, Glob, GlobOptions};
use codevalanche_text_core::TextLimits;

use crate::error::{WorkspaceError, WorkspaceErrorCode, WorkspaceResult};

/// The policy document format this kernel understands.
///
/// A document announcing a different version is refused rather than
/// interpreted optimistically: a policy the enforcer half-understands is worse
/// than no policy, because it reads as enforcement.
pub const POLICY_FORMAT: &str = "codevalanche-workspace-path-policy/v1";

/// What a rule does when it matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyEffect {
    /// The path may be read and written.
    Allow,
    /// The path may be read but never written.
    ReadOnly,
    /// The path may not even be read. Used for secret material, where the
    /// content reaching an agent's context is itself the harm.
    Deny,
}

impl PolicyEffect {
    #[inline]
    pub const fn permits_read(self) -> bool {
        matches!(self, Self::Allow | Self::ReadOnly)
    }

    #[inline]
    pub const fn permits_write(self) -> bool {
        matches!(self, Self::Allow)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::ReadOnly => "read_only",
            Self::Deny => "deny",
        }
    }
}

/// One rule: a glob, an effect, and the sentence the user will read.
///
/// `reason` is required rather than optional. A refusal the product cannot
/// explain is a refusal the user experiences as a bug, and the only place that
/// sentence can be written correctly is next to the rule that causes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRule {
    /// Stable identifier, so a decision can name the rule that produced it and
    /// a test can pin a specific rule without depending on its position.
    pub id: String,
    /// Glob against the workspace-relative, forward-slash path.
    pub pattern: String,
    pub effect: PolicyEffect,
    /// User-facing explanation, rendered verbatim by the cockpit.
    pub reason: String,
    /// When true, this rule is not overridden by an explicit caller grant.
    /// Secret material sets it; a merely-cautious rule does not.
    #[serde(default)]
    pub absolute: bool,
}

/// An ordered, first-match-wins rule set with an explicit default.
///
/// Order matters and is preserved exactly as authored. The alternative —
/// specificity scoring — sounds better and is a reliable source of surprises:
/// nobody can predict which of two overlapping globs a scorer will prefer,
/// whereas everybody can read a list top to bottom.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyDocument {
    pub format: String,
    /// Monotonic revision, carried into receipts so a decision can be traced to
    /// the exact policy that produced it.
    pub revision: u64,
    pub rules: Vec<PolicyRule>,
    /// Applied when no rule matches.
    pub default_effect: PolicyEffect,
    /// Reason for the default.
    pub default_reason: String,
}

impl PolicyDocument {
    /// A permissive document, for tests and for callers that supply their own
    /// authority upstream. Never a production default.
    pub fn allow_all() -> Self {
        Self {
            format: POLICY_FORMAT.to_owned(),
            revision: 0,
            rules: Vec::new(),
            default_effect: PolicyEffect::Allow,
            default_reason: "no policy rules are configured".to_owned(),
        }
    }
}

/// The verdict for one path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyVerdict {
    pub effect: PolicyEffect,
    pub reason: String,
    /// The rule that decided, or `None` when the default applied.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
    pub absolute: bool,
    /// The policy revision that produced this verdict.
    pub revision: u64,
}

impl PolicyVerdict {
    #[inline]
    pub const fn permits_write(&self) -> bool {
        self.effect.permits_write()
    }

    #[inline]
    pub const fn permits_read(&self) -> bool {
        self.effect.permits_read()
    }
}

/// What the caller asked to do with a path, so the verdict can be checked
/// against the right permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    Read,
    Write,
}

/// A decision: the verdict plus whether it permits the requested access.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyDecision {
    pub path: String,
    pub access: Access,
    pub permitted: bool,
    pub verdict: PolicyVerdict,
}

/// A compiled policy: the rules with their globs precompiled.
///
/// Compilation is separate from evaluation because a workspace batch evaluates
/// hundreds of paths against the same document, and recompiling a glob per path
/// turns a linear operation into a quadratic one.
#[derive(Debug)]
pub struct PathPolicy {
    revision: u64,
    default_effect: PolicyEffect,
    default_reason: String,
    rules: Vec<CompiledRule>,
}

#[derive(Debug)]
struct CompiledRule {
    id: String,
    glob: Glob,
    effect: PolicyEffect,
    reason: String,
    absolute: bool,
}

impl PathPolicy {
    /// Compiles a policy document, refusing an unknown format or a malformed
    /// glob.
    ///
    /// A malformed rule is a hard failure, never a skipped rule: silently
    /// dropping an unparseable `deny` turns a typo into an authorization
    /// bypass.
    pub fn compile(document: &PolicyDocument) -> WorkspaceResult<Self> {
        if document.format != POLICY_FORMAT {
            return Err(WorkspaceError::new(
                WorkspaceErrorCode::PathInvalid,
                format!(
                    "policy format {:?} is not {POLICY_FORMAT}; refusing to interpret it",
                    document.format
                ),
            ));
        }
        let limits = TextLimits::DEFAULT;
        let glob_options = GlobOptions {
            case_insensitive: cfg!(windows),
            allow_leading_dot: true,
            separator: '/',
        };
        let mut rules = Vec::with_capacity(document.rules.len());
        for rule in &document.rules {
            if rule.id.trim().is_empty() {
                return Err(WorkspaceError::new(
                    WorkspaceErrorCode::PathInvalid,
                    "every policy rule needs a non-empty id",
                ));
            }
            if rule.reason.trim().is_empty() {
                return Err(WorkspaceError::new(
                    WorkspaceErrorCode::PathInvalid,
                    format!(
                        "policy rule {:?} has no reason; refusals must be explainable",
                        rule.id
                    ),
                ));
            }
            let glob = compile_glob(&rule.pattern, &glob_options, &limits).map_err(|error| {
                WorkspaceError::new(
                    WorkspaceErrorCode::PathInvalid,
                    format!(
                        "policy rule {:?} has an invalid pattern {:?}: {}",
                        rule.id, rule.pattern, error.detail
                    ),
                )
            })?;
            rules.push(CompiledRule {
                id: rule.id.clone(),
                glob,
                effect: rule.effect,
                reason: rule.reason.clone(),
                absolute: rule.absolute,
            });
        }
        Ok(Self {
            revision: document.revision,
            default_effect: document.default_effect,
            default_reason: document.default_reason.clone(),
            rules,
        })
    }

    /// A policy that permits everything. Tests and callers whose authority is
    /// enforced entirely upstream.
    pub fn allow_all() -> Self {
        Self {
            revision: 0,
            default_effect: PolicyEffect::Allow,
            default_reason: "no policy rules are configured".to_owned(),
            rules: Vec::new(),
        }
    }

    #[inline]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    #[inline]
    pub fn rule_count(&self) -> usize {
        self.rules.len()
    }

    /// Evaluates `path` against the rules, first match wins.
    ///
    /// `path` must already be workspace-relative and forward-slash separated;
    /// feeding a raw OS path here would let a backslash-separated form miss
    /// every rule, which is why validation happens before this is ever called.
    pub fn evaluate(&self, path: &str) -> PolicyVerdict {
        for rule in &self.rules {
            if rule.glob.is_match(path) {
                return PolicyVerdict {
                    effect: rule.effect,
                    reason: rule.reason.clone(),
                    rule_id: Some(rule.id.clone()),
                    absolute: rule.absolute,
                    revision: self.revision,
                };
            }
        }
        PolicyVerdict {
            effect: self.default_effect,
            reason: self.default_reason.clone(),
            rule_id: None,
            absolute: false,
            revision: self.revision,
        }
    }

    /// Evaluates and answers whether the requested access is permitted.
    pub fn decide(&self, path: &str, access: Access) -> PolicyDecision {
        let verdict = self.evaluate(path);
        let permitted = match access {
            Access::Read => verdict.permits_read(),
            Access::Write => verdict.permits_write(),
        };
        PolicyDecision { path: path.to_owned(), access, permitted, verdict }
    }

    /// Decides, and converts a refusal into the typed error the cockpit
    /// renders.
    pub fn require(&self, path: &str, access: Access) -> WorkspaceResult<PolicyVerdict> {
        let decision = self.decide(path, access);
        if decision.permitted {
            return Ok(decision.verdict);
        }
        Err(WorkspaceError::path_refused(path, decision.verdict.reason.clone()))
    }

    /// Decides for a whole batch in one pass, returning every refusal rather
    /// than only the first.
    ///
    /// Returning all of them matters: an agent that fixes one refused path and
    /// resubmits, only to hit the next, burns a turn per path. One response
    /// listing all of them lets it fix the batch once.
    pub fn decide_all<'a, I>(&self, paths: I, access: Access) -> Vec<PolicyDecision>
    where
        I: IntoIterator<Item = &'a str>,
    {
        paths.into_iter().map(|path| self.decide(path, access)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(rules: Vec<PolicyRule>, default_effect: PolicyEffect) -> PolicyDocument {
        PolicyDocument {
            format: POLICY_FORMAT.to_owned(),
            revision: 7,
            rules,
            default_effect,
            default_reason: "default".to_owned(),
        }
    }

    fn rule(id: &str, pattern: &str, effect: PolicyEffect) -> PolicyRule {
        PolicyRule {
            id: id.to_owned(),
            pattern: pattern.to_owned(),
            effect,
            reason: format!("because of {id}"),
            absolute: false,
        }
    }

    #[test]
    fn an_unknown_format_is_refused_rather_than_interpreted() {
        let mut doc = document(Vec::new(), PolicyEffect::Allow);
        doc.format = "codevalanche-workspace-path-policy/v2".to_owned();
        let error = PathPolicy::compile(&doc).expect_err("must refuse");
        assert_eq!(error.code, WorkspaceErrorCode::PathInvalid);
        assert!(error.detail.contains("v2"), "detail should name the format: {}", error.detail);
    }

    #[test]
    fn a_malformed_glob_fails_compilation_instead_of_being_skipped() {
        let doc =
            document(vec![rule("bad", "src/[unclosed", PolicyEffect::Deny)], PolicyEffect::Allow);
        let error = PathPolicy::compile(&doc).expect_err("must refuse");
        assert_eq!(error.code, WorkspaceErrorCode::PathInvalid);
        assert!(error.detail.contains("bad"), "detail should name the rule: {}", error.detail);
    }

    #[test]
    fn a_rule_without_a_reason_is_refused() {
        let mut bad = rule("silent", "**/*.env", PolicyEffect::Deny);
        bad.reason = "   ".to_owned();
        let doc = document(vec![bad], PolicyEffect::Allow);
        let error = PathPolicy::compile(&doc).expect_err("must refuse");
        assert!(error.detail.contains("reason"), "detail: {}", error.detail);
    }

    #[test]
    fn first_match_wins_in_authored_order() {
        let doc = document(
            vec![
                rule("allow-readme", "docs/README.md", PolicyEffect::Allow),
                rule("deny-docs", "docs/**", PolicyEffect::Deny),
            ],
            PolicyEffect::Allow,
        );
        let policy = PathPolicy::compile(&doc).expect("compile");
        assert_eq!(policy.evaluate("docs/README.md").rule_id.as_deref(), Some("allow-readme"));
        assert_eq!(policy.evaluate("docs/other.md").rule_id.as_deref(), Some("deny-docs"));
    }

    #[test]
    fn the_default_applies_when_nothing_matches_and_carries_the_revision() {
        let doc =
            document(vec![rule("deny-env", "**/.env", PolicyEffect::Deny)], PolicyEffect::ReadOnly);
        let policy = PathPolicy::compile(&doc).expect("compile");
        let verdict = policy.evaluate("src/main.rs");
        assert_eq!(verdict.effect, PolicyEffect::ReadOnly);
        assert!(verdict.rule_id.is_none());
        assert_eq!(verdict.revision, 7);
    }

    #[test]
    fn read_only_permits_read_and_refuses_write() {
        let doc =
            document(vec![rule("lock", "**/*.lock", PolicyEffect::ReadOnly)], PolicyEffect::Allow);
        let policy = PathPolicy::compile(&doc).expect("compile");
        assert!(policy.decide("a/b.lock", Access::Read).permitted);
        assert!(!policy.decide("a/b.lock", Access::Write).permitted);
        let error = policy.require("a/b.lock", Access::Write).expect_err("must refuse");
        assert_eq!(error.code, WorkspaceErrorCode::PathRefused);
        assert_eq!(error.detail, "because of lock");
    }

    #[test]
    fn deny_refuses_read_as_well_as_write() {
        let doc =
            document(vec![rule("secret", "**/.env*", PolicyEffect::Deny)], PolicyEffect::Allow);
        let policy = PathPolicy::compile(&doc).expect("compile");
        assert!(!policy.decide(".env", Access::Read).permitted);
        assert!(!policy.decide(".env.local", Access::Read).permitted);
        assert!(!policy.decide("app/.env.production", Access::Write).permitted);
        assert!(policy.decide("app/env.ts", Access::Write).permitted);
    }

    #[test]
    fn decide_all_reports_every_refusal_not_just_the_first() {
        let doc =
            document(vec![rule("no-config", "config/**", PolicyEffect::Deny)], PolicyEffect::Allow);
        let policy = PathPolicy::compile(&doc).expect("compile");
        let decisions =
            policy.decide_all(["config/a.json", "src/ok.rs", "config/b.json"], Access::Write);
        let refused: Vec<&str> =
            decisions.iter().filter(|d| !d.permitted).map(|d| d.path.as_str()).collect();
        assert_eq!(refused, vec!["config/a.json", "config/b.json"]);
    }

    #[test]
    fn allow_all_permits_everything_and_reports_no_rules() {
        let policy = PathPolicy::allow_all();
        assert_eq!(policy.rule_count(), 0);
        assert!(policy.decide("anything/at/all", Access::Write).permitted);
        assert_eq!(policy.revision(), 0);
    }

    #[test]
    fn absolute_rules_are_marked_in_the_verdict() {
        let mut secret = rule("secret", "secrets/**", PolicyEffect::Deny);
        secret.absolute = true;
        let doc = document(vec![secret], PolicyEffect::Allow);
        let policy = PathPolicy::compile(&doc).expect("compile");
        assert!(policy.evaluate("secrets/key.pem").absolute);
        assert!(!policy.evaluate("src/main.rs").absolute);
    }

    #[test]
    fn the_document_round_trips_through_json() {
        let doc = document(
            vec![
                rule("a", "**/*.rs", PolicyEffect::Allow),
                rule("b", "**/*.lock", PolicyEffect::ReadOnly),
            ],
            PolicyEffect::Deny,
        );
        let json = serde_json::to_string(&doc).expect("serialize");
        let back: PolicyDocument = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, doc);
    }
}

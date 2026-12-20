use std::fs;
use std::path::PathBuf;

use codevalanche_computer_use_protocol::{
    ApplicationIdentity, ApplicationRule, ComputerUseError, ComputerUseErrorCode, ControlTier,
    GrantDecision, GrantScope,
};
use serde::{Deserialize, Serialize};

const GRANT_STORE_VERSION: &str = "codevalanche.computer-use-grants@1";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct GrantDocument {
    schema_version: String,
    rules: Vec<ApplicationRule>,
}

#[derive(Clone, Debug)]
pub struct ComputerUseGrantStore {
    path: PathBuf,
    rules: Vec<ApplicationRule>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum GrantAuthorization {
    Allowed,
    Denied,
    Missing,
}

impl ComputerUseGrantStore {
    pub fn empty(path: PathBuf) -> Self {
        Self {
            path,
            rules: Vec::new(),
        }
    }

    pub fn load(path: PathBuf) -> Result<Self, ComputerUseError> {
        if !path.is_file() {
            return Ok(Self::empty(path));
        }
        let text = fs::read_to_string(&path).map_err(store_io_error)?;
        let document: GrantDocument = serde_json::from_str(&text).map_err(|_| {
            ComputerUseError::new(
                ComputerUseErrorCode::RequestInvalid,
                "The Computer Use application grant store is malformed.",
                false,
            )
        })?;
        if document.schema_version != GRANT_STORE_VERSION {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::ProtocolMismatch,
                "The Computer Use application grant store version is unsupported.",
                false,
            ));
        }
        for rule in &document.rules {
            rule.validate()?;
        }
        // A task belongs to the live host, even if its run id is replayed
        // after a crash. Only the person's persistent app policy survives.
        Ok(Self {
            path,
            rules: document
                .rules
                .into_iter()
                .filter(|rule| {
                    rule.decision != GrantDecision::Allow || rule.scope == GrantScope::Always
                })
                .collect(),
        })
    }

    pub fn upsert(&mut self, rule: ApplicationRule) -> Result<(), ComputerUseError> {
        rule.validate()?;
        let always_allow =
            rule.decision == GrantDecision::Allow && rule.scope == GrantScope::Always;
        let companion_id = rollback_deny_grant_id(&rule.grant_id);
        self.rules.retain(|existing| {
            if existing.grant_id == rule.grant_id || existing.grant_id == companion_id {
                return false;
            }
            // One "Always allow" per application: a second one for the same
            // identity replaces the first, so Settings lists the app once and
            // one Remove really withdraws it.
            !(always_allow
                && existing.decision == GrantDecision::Allow
                && existing.scope == GrantScope::Always
                && existing.revoked_at_ms.is_none()
                && crate::application_identity::supersedes_always_allow(
                    &existing.identity,
                    &rule.identity,
                ))
        });
        // A content-bound "Never allow" also keeps a path-only deny that code
        // from before content identity still matches, so a revert never
        // turns the person's refusal back into "ask" (CU-W05 rollback).
        let companion = (rule.decision == GrantDecision::Deny)
            .then(|| crate::application_identity::path_only_deny_identity(&rule.identity))
            .flatten()
            .map(|identity| ApplicationRule {
                grant_id: companion_id,
                identity,
                ..rule.clone()
            });
        self.rules.push(rule);
        if let Some(companion) = companion {
            companion.validate()?;
            self.rules.push(companion);
        }
        self.prune_history();
        Ok(())
    }

    /// Withdraw every approval that lasts only for `run_id`: what the user
    /// granted for one task ends when they stop that task's Computer Use.
    /// "Always allow" rules are untouched. Returns whether anything changed.
    pub fn revoke_run_grants(&mut self, run_id: &str, revoked_at_ms: u64) -> bool {
        let mut changed = false;
        for rule in &mut self.rules {
            if rule.decision == GrantDecision::Allow
                && matches!(rule.scope, GrantScope::Once | GrantScope::Session)
                && rule.revoked_at_ms.is_none()
                && rule.session_id.as_deref() == Some(run_id)
            {
                rule.revoked_at_ms = Some(revoked_at_ms);
                changed = true;
            }
        }
        changed
    }

    /// Keep the rule file bounded. Every "Allow for this task" adds one rule
    /// that is useless once its run is over, so without a bound the file grew
    /// by one entry per task forever. Live "Always allow" and deny rules are
    /// never dropped; task-scoped and withdrawn rules keep only the newest few.
    fn prune_history(&mut self) {
        const MAX_TRANSIENT_RULES: usize = 64;
        let transient = |rule: &ApplicationRule| {
            rule.revoked_at_ms.is_some()
                || matches!(rule.scope, GrantScope::Once | GrantScope::Session)
        };
        let transient_count = self.rules.iter().filter(|rule| transient(rule)).count();
        if transient_count <= MAX_TRANSIENT_RULES {
            return;
        }
        let mut stamps = self
            .rules
            .iter()
            .filter(|rule| transient(rule))
            .map(|rule| rule.approved_at_ms)
            .collect::<Vec<_>>();
        stamps.sort_unstable();
        let mut to_drop = transient_count - MAX_TRANSIENT_RULES;
        let Some(&cutoff) = stamps.get(to_drop - 1) else {
            return;
        };
        self.rules.retain(|rule| {
            if to_drop > 0 && transient(rule) && rule.approved_at_ms <= cutoff {
                to_drop -= 1;
                return false;
            }
            true
        });
    }

    pub fn revoke(&mut self, grant_id: &str, revoked_at_ms: u64) -> bool {
        let companion_id = rollback_deny_grant_id(grant_id);
        let mut found = false;
        for rule in &mut self.rules {
            if rule.grant_id == grant_id || rule.grant_id == companion_id {
                if rule.revoked_at_ms.is_none() {
                    rule.revoked_at_ms = Some(revoked_at_ms);
                }
                found = true;
            }
        }
        found
    }

    pub fn rules(&self) -> Vec<ApplicationRule> {
        self.rules.clone()
    }

    /// Whether `identity` may be controlled at `control_tier` by the run
    /// `session_id`.
    ///
    /// The answer depends on the application's identity, never on the grant
    /// id. The grant id used to be whatever the model typed into
    /// `computer_begin_session`, and "Always allow" only matched that exact
    /// string, so the next task (which invented another id) was asked again
    /// while Settings listed the app as always allowed. A grant id is now only
    /// the name a rule is revoked by. `_grant_id` stays in the signature so
    /// callers that still pass one keep compiling.
    pub fn authorize(
        &self,
        _grant_id: &str,
        identity: &ApplicationIdentity,
        control_tier: ControlTier,
        session_id: &str,
    ) -> GrantAuthorization {
        if self.rules.iter().any(|rule| {
            rule.decision == GrantDecision::Deny
                && rule.revoked_at_ms.is_none()
                && crate::application_identity::deny_covers(&rule.identity, identity)
        }) {
            return GrantAuthorization::Denied;
        }
        if self.rules.iter().any(|rule| {
            rule.decision == GrantDecision::Allow
                && rule.revoked_at_ms.is_none()
                && crate::application_identity::allow_covers(rule, identity)
                && tier_allows(rule.control_tier, control_tier)
                && match rule.scope {
                    GrantScope::Always => true,
                    GrantScope::Once | GrantScope::Session => {
                        rule.session_id.as_deref() == Some(session_id)
                    }
                }
        }) {
            GrantAuthorization::Allowed
        } else {
            GrantAuthorization::Missing
        }
    }

    pub fn allows(
        &self,
        grant_id: &str,
        identity: &ApplicationIdentity,
        control_tier: ControlTier,
        session_id: &str,
    ) -> bool {
        self.authorize(grant_id, identity, control_tier, session_id) == GrantAuthorization::Allowed
    }

    pub fn save(&self) -> Result<(), ComputerUseError> {
        let parent = self.path.parent().ok_or_else(|| {
            ComputerUseError::new(
                ComputerUseErrorCode::RequestInvalid,
                "The Computer Use application grant path has no parent directory.",
                false,
            )
        })?;
        fs::create_dir_all(parent).map_err(store_io_error)?;
        let document = GrantDocument {
            schema_version: GRANT_STORE_VERSION.to_owned(),
            rules: self.rules.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&document).map_err(|_| {
            ComputerUseError::new(
                ComputerUseErrorCode::RequestInvalid,
                "The Computer Use application grant store could not be serialized.",
                false,
            )
        })?;
        // The canonical writer stages a sibling, syncs it and replaces the old
        // file without a deletion gap; a failed replacement keeps the previous
        // policy on disk and removes only its own staging file.
        codevalanche_fs_journal::atomic::replace_file(&self.path, &bytes)
            .map_err(|error| store_io_error(std::io::Error::other(error)))
    }
}

fn tier_allows(granted: ControlTier, requested: ControlTier) -> bool {
    match granted {
        ControlTier::Full => requested != ControlTier::Denied,
        ControlTier::ClickOnly => {
            matches!(requested, ControlTier::ClickOnly | ControlTier::ViewOnly)
        }
        ControlTier::ViewOnly => requested == ControlTier::ViewOnly,
        ControlTier::Denied => false,
    }
}

fn store_io_error(error: std::io::Error) -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::Unavailable,
        format!("Computer Use application grant storage failed: {error}"),
        false,
    )
}

/// The grant id of the path-only companion kept next to a content-bound deny
/// (see `path_only_deny_identity`). Derived from the deny's own grant id so a
/// Remove of that deny withdraws both, and bounded whatever the id's length.
pub const ROLLBACK_DENY_GRANT_PREFIX: &str = "rollback-deny:";

pub fn rollback_deny_grant_id(grant_id: &str) -> String {
    use sha2::{Digest, Sha256};
    format!(
        "{ROLLBACK_DENY_GRANT_PREFIX}{:x}",
        Sha256::digest(grant_id.as_bytes())
    )
}

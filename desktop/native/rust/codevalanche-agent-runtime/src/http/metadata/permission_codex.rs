//! Codex permission discovery over a read-only metadata session.
use super::{
    check_budget, read_codex_configured_mode, PermissionBinding, PermissionLease, PermissionProfile,
};
use crate::{fn2_adapter::MetadataCodexSession, AgentError, AgentResult};
use serde_json::{json, Value};
use std::sync::{atomic::AtomicBool, Mutex};
use std::time::Instant;

/// A concrete Codex metadata probe backed by FN2's read-only program lease.
/// It cannot start a turn and never touches quota reservation.
pub struct CodexPermissionLease {
    binding: PermissionBinding,
    program: Mutex<Option<crate::fn2_adapter::MetadataProgramLease>>,
    helper: std::path::PathBuf,
}
impl CodexPermissionLease {
    pub fn new(
        binding: PermissionBinding,
        program: crate::fn2_adapter::MetadataProgramLease,
        helper: std::path::PathBuf,
    ) -> AgentResult<Self> {
        if binding.harness != "codex"
            || binding.binary_identity != program.binary_identity()
            || binding.credential_generation != program.account_generation()
            || binding.policy_revision.as_deref() != program.policy_revision()
            || binding.workspace_scope.is_none()
            || !helper.is_absolute()
        {
            return Err(AgentError::new(
                503,
                "permission_binding_unavailable",
                "permission_binding_unavailable",
            ));
        }
        program.assert_current()?;
        Ok(Self {
            binding,
            program: Mutex::new(Some(program)),
            helper,
        })
    }

    /// Each read borrows the program for exactly one metadata session. Finish
    /// and return it even on a failed exchange, then recheck successful reads.
    fn with_session<T>(
        &self,
        cancelled: &AtomicBool,
        deadline: Instant,
        read: impl FnOnce(&mut MetadataCodexSession) -> AgentResult<T>,
    ) -> AgentResult<T> {
        check_budget(cancelled, deadline)?;
        let program = self
            .program
            .lock()
            .map_err(|_| {
                AgentError::new(
                    503,
                    "permission_binding_unavailable",
                    "permission_binding_unavailable",
                )
            })?
            .take()
            .ok_or_else(|| {
                AgentError::new(
                    503,
                    "permission_binding_unavailable",
                    "permission_binding_unavailable",
                )
            })?;
        let mut session = program.open_codex_session(self.helper.clone())?;
        let package: Value = serde_json::from_str(include_str!(
            "../../../../../../../package.json"
        ))
        .map_err(|_| {
            AgentError::new(
                503,
                "codex_permissions_unavailable",
                "codex_permissions_unavailable",
            )
        })?;
        let version = package["version"].as_str().unwrap_or("0.0.0");
        let remaining = || deadline.saturating_duration_since(Instant::now());
        let result = (|| {
            check_budget(cancelled, deadline)?;
            let initialized = session.request(
                "initialize",
                json!({
                    "clientInfo":{"name":"codevalanche","title":"Codevalanche","version":version},
                    "capabilities":{"experimentalApi":true,"requestAttestation":false}
                }),
                remaining(),
            )?;
            if !initialized.is_object() {
                return Err(AgentError::new(
                    503,
                    "codex_permissions_unavailable",
                    "codex_permissions_unavailable",
                ));
            }
            session.initialized()?;
            read(&mut session)
        })();
        let recovered = session.finish();
        if let Ok(program) = recovered {
            if let Ok(mut slot) = self.program.lock() {
                *slot = Some(program);
            }
        }
        let output = result?;
        check_budget(cancelled, deadline)?;
        self.assert_current()?;
        Ok(output)
    }
}
impl PermissionLease for CodexPermissionLease {
    fn binding(&self) -> &PermissionBinding {
        &self.binding
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.program
            .lock()
            .map_err(|_| {
                AgentError::new(
                    503,
                    "permission_binding_unavailable",
                    "permission_binding_unavailable",
                )
            })?
            .as_ref()
            .ok_or_else(|| {
                AgentError::new(
                    503,
                    "permission_binding_unavailable",
                    "permission_binding_unavailable",
                )
            })?
            .assert_current()
    }
    fn codex_start_mode(
        &self,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Option<Value>> {
        self.with_session(cancelled, deadline, |session| {
            check_budget(cancelled, deadline)?;
            let response = session.request(
                "config/read",
                json!({"cwd":self.binding.workspace_scope}),
                deadline.saturating_duration_since(Instant::now()),
            )?;
            Ok(read_codex_configured_mode(&response["config"]))
        })
    }
    fn codex_profiles(
        &self,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> AgentResult<(Vec<PermissionProfile>, usize)> {
        self.with_session(cancelled, deadline, |session| {
            read_profiles(self.binding.workspace_scope.as_deref(), cancelled, deadline, |params| {
                session.request(
                    "permissionProfile/list",
                    params,
                    deadline.saturating_duration_since(Instant::now()),
                )
            })
        })
    }
    fn claude_modes(
        &self,
        _: &AtomicBool,
        _: Instant,
    ) -> AgentResult<Vec<String>> {
        Err(AgentError::new(
            503,
            "claude_permission_discovery_unavailable",
            "claude_permission_discovery_unavailable",
        ))
    }
    fn gemini_modes(
        &self,
        _: &AtomicBool,
        _: Instant,
    ) -> AgentResult<Vec<String>> {
        Err(AgentError::new(
            503,
            "gemini_permission_discovery_unavailable",
            "gemini_permission_discovery_unavailable",
        ))
    }
}

fn read_profiles(
    workspace: Option<&str>,
    cancelled: &AtomicBool,
    deadline: Instant,
    mut page_for: impl FnMut(Value) -> AgentResult<Value>,
) -> AgentResult<(Vec<PermissionProfile>, usize)> {
    let mut profiles = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut dropped = 0;
    let mut cursor: Option<String> = None;
    for _ in 0..10 {
        check_budget(cancelled, deadline)?;
        let mut params = json!({"cwd":workspace,"limit":100});
        if let Some(c) = &cursor {
            params["cursor"] = json!(c);
        }
        let page = page_for(params)?;
        let rows = page["data"].as_array().ok_or_else(|| {
            AgentError::new(
                503,
                "codex_permissions_unavailable",
                "codex_permissions_unavailable",
            )
        })?;
        for row in rows {
            let id = row["id"].as_str().filter(|s| {
                !s.is_empty() && s.trim() == *s && s.encode_utf16().count() <= 256
            });
            let description = row
                .get("description")
                .filter(|v| v.is_null() || v.is_string());
            let allowed = row["allowed"].as_bool();
            match (id, description, allowed) {
                (Some(id), Some(description), Some(allowed)) => {
                    if seen.insert(id.to_owned()) {
                        profiles.push(PermissionProfile {
                            id: id.into(),
                            description: description.as_str().map(str::to_owned),
                            allowed,
                        });
                    }
                }
                _ => dropped += 1,
            }
        }
        cursor = match page.get("nextCursor").or_else(|| page.get("next_cursor")) {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
            _ => {
                return Err(AgentError::new(
                    503,
                    "codex_permissions_unavailable",
                    "codex_permissions_unavailable",
                ))
            }
        };
        if cursor.is_none() {
            return Ok((profiles, dropped));
        }
    }
    Err(AgentError::new(
        503,
        "codex_permissions_unavailable",
        "codex_permissions_unavailable",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    #[test]
    fn profile_pages_preserve_the_first_decision_and_reject_malformed_rows() {
        let mut calls = 0;
        let deadline = Instant::now() + Duration::from_secs(5);
        let (profiles, dropped) = read_profiles(Some("project"), &AtomicBool::new(false), deadline, |params| {
            assert_eq!(params["cwd"], "project");
            assert_eq!(params["limit"], 100);
            calls += 1;
            if calls == 1 {
                assert!(params.get("cursor").is_none());
                return Ok(json!({"data":[
                    {"id":":opaque","description":null,"allowed":false},
                    {"id":" bad","description":null,"allowed":true},
                    {"id":"missing","description":null}
                ],"next_cursor":"page-two"}));
            }
            assert_eq!(params["cursor"], "page-two");
            Ok(json!({"data":[
                {"id":":opaque","description":null,"allowed":true},
                {"id":"next","description":"Example","allowed":true}
            ],"nextCursor":null}))
        }).unwrap();
        assert_eq!(calls, 2);
        assert_eq!(dropped, 2);
        assert_eq!(profiles.len(), 2);
        assert_eq!(profiles[0].id, ":opaque");
        assert!(!profiles[0].allowed);
        assert_eq!(profiles[1].id, "next");
        assert_eq!(profiles[1].description.as_deref(), Some("Example"));
        assert!(profiles[1].allowed);
    }

    #[test]
    fn incomplete_or_cancelled_lists_never_return_partial_permissions() {
        let deadline = Instant::now() + Duration::from_secs(5);
        for (page, expected) in [
            (json!({"data":null}), 1),
            (json!({"data":[],"nextCursor":""}), 1),
            (json!({"data":[],"nextCursor":"more"}), 10),
        ] {
            let mut calls = 0;
            let error = read_profiles(Some("project"), &AtomicBool::new(false), deadline, |_| {
                calls += 1;
                Ok(page.clone())
            }).unwrap_err();
            assert_eq!(calls, expected);
            assert_eq!(error.status, 503);
            assert_eq!(error.code, "codex_permissions_unavailable");
        }
        let cancelled = AtomicBool::new(false);
        let error = read_profiles(Some("project"), &cancelled, deadline, |_| {
            assert!(!cancelled.swap(true, Ordering::SeqCst));
            Ok(json!({"data":[{"id":"one","description":null,"allowed":true}],"nextCursor":"more"}))
        }).unwrap_err();
        assert_eq!(error.code, "permission_discovery_cancelled");
    }
}

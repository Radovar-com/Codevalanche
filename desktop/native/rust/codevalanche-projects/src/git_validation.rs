use crate::{ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// The UI can pin a confirmation to the repository it displayed. This field
/// never selects a filesystem path. The resolved project or agent copy does.
pub(super) fn check_target(m: &Value, root: &std::path::Path, body: &Value) -> ProjectsResult<()> {
    if let Some(expected) = body.get("expectedRepositoryRoot") {
        let current = super::git_path(&root.canonicalize()?);
        if expected.as_str() != Some(current.as_str()) {
            return Err(super::error(
                "status_stale",
                "The repository changed. Refresh Changes and review again.",
            ));
        }
    }
    // Agent copies support Git changes, but never project-level setup.
    if super::scoped_to_agent_copy(m)
        && (matches!(body["action"].as_str(), Some("init" | "worktree-create" | "worktree-remove"))
            || body["surface"] == "git_settings")
    {
        return Err(ProjectsError::new(409, "agent_copy_scope_refused", "This action belongs to the project folder, not to the agent's copy."));
    }
    Ok(())
}

/// Activity does not read the full patch. Compare its inexpensive snapshot
/// inside the existing Git guard, including a branch switch at the same SHA.
pub(super) fn check_reviewed_branch(state: &Value, body: &Value) -> ProjectsResult<()> {
    for (expected, observed) in [("expectedBranch", "currentBranch"), ("expectedHeadSha", "headSha")] {
        if body.get(expected).is_some_and(|v| v != &state[observed]) {
            return Err(super::error(
                "status_stale",
                "The branch or commit changed. Refresh Git and review again.",
            ));
        }
    }
    Ok(())
}

/// File edits in an agent's copy are refused by the Files route. Reflect the
/// same scope after refresh and after a successful Git operation.
pub(super) fn with_scope(m: &Value, mut reply: Value) -> Value {
    for pointer in ["/changes", "/state", "/result/state"] {
        if let Some(view) = reply.pointer_mut(pointer).filter(|v| v.is_object()) {
            view["agentCopyReadOnly"] = Value::Bool(super::scoped_to_agent_copy(m));
        }
    }
    reply
}

pub fn validate(method: &str, q: &BTreeMap<String, String>, body: &Value) -> ProjectsResult<()> {
    let mut issues = vec![];
    if method == "GET" {
        for (k, max) in [
            ("view", 64),
            ("group", 64),
            ("ignoreWhitespace", 16),
            ("path", 4096),
            ("base", 255),
            ("sha", 64),
            ("skip", 10),
        ] {
            // The query schema is zod (code points); the body's refine is `.length`.
            if q.get(k).is_some_and(|v| v.chars().count() > max) {
                issues.push(json!({"code":"too_big","path":[k],"message":format!("Too big: expected string to have <={max} characters")}))
            }
        }
        if !issues.is_empty() {
            return Err(ProjectsError::new(
                400,
                "git_request_invalid",
                "The Git request has a field that is too long.",
            )
            .with_details(json!({"issues":issues})));
        }
        return Ok(());
    }
    if method != "POST" {
        return Ok(());
    }
    if !body.is_object() {
        return Err(ProjectsError::new(400, "", "Invalid request body"));
    }
    for (k, max) in [
        ("surface", 64),
        ("action", 64),
        ("statusToken", 1024),
        ("message", 200000),
        ("branch", 1024),
        ("startPoint", 1024),
        ("worktreePath", 4096),
        ("originalBranch", 1024),
        ("path", 4096),
        ("group", 64),
        ("hunkHeader", 2048),
        ("modelId", 512),
    ] {
        if body
            .get(k)
            .and_then(Value::as_str)
            .is_some_and(|v| v.encode_utf16().count() > max)
        {
            issues.push(json!({"code":"custom","path":[k],"message":"Invalid input"}))
        }
    }
    if body["paths"].as_array().is_some_and(|a| {
        a.iter()
            .any(|v| v.as_str().is_some_and(|s| s.encode_utf16().count() > 4096))
    }) {
        issues.push(json!({"code":"custom","path":["paths"],"message":"Invalid input"}))
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(ProjectsError::new(
            400,
            "git_request_invalid",
            "The Git request has a field that is too long or the wrong shape.",
        )
        .with_details(json!({"issues":issues})))
    }
}

//! Native Agent authority is supplied by its owning permission/session service.
//! No grant can be deserialized from an HTTP body and no model is selected here.
use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::Value;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq)]
pub struct AgentMutationEdit {
    pub relative_path: String,
    pub content: Option<String>,
    pub expected_previous_content_sha256: Option<String>,
}
#[derive(Debug, Clone, PartialEq)]
pub struct AgentMutation {
    pub files: Vec<AgentMutationEdit>,
    pub source: String,
    pub actor: String,
    pub summary: String,
    pub turn_id: Option<String>,
    pub source_label: String,
}
#[derive(Debug, Clone, PartialEq)]
pub struct AgentMutationScope {
    pub tenant_id: String,
    pub owner_id: String,
    pub workspace_id: String,
    pub workspace_root: PathBuf,
    pub manifest: Value,
    pub mutation: AgentMutation,
}
#[derive(Debug, Clone)]
pub struct MaterializedAgentFile {
    pub relative_path: String,
    pub previous_bytes: Option<Vec<u8>>,
    pub previous_content_sha256: Option<String>,
    /// Filled before the final current-authority assertion, after the shared
    /// kernel-compatible encoder has planned the exact physical bytes.
    pub written_content_sha256: Option<String>,
    pub effective: bool,
}
pub struct MaterializedAgentMutation<'a> {
    pub scope: &'a AgentMutationScope,
    pub files: &'a [MaterializedAgentFile],
}

pub trait NativeAgentMutationAuthority {
    /// Admit the fresh canonical manifest, exact actor/source/turn and intents
    /// before project bytes are read. This is the real replayable grant/session
    /// and path-rule owner, including the existing Full-access run policy.
    fn admit<'a>(
        &'a self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
    ) -> ProjectsResult<Box<dyn NativeAgentMutationReservation + 'a>>;
}
pub trait NativeAgentMutationReservation {
    fn scope(&self) -> &AgentMutationScope;
    /// Risk admission and serialized-transition readiness precede conformance.
    fn prepare(
        &mut self,
        ctx: &ProjectsContext,
        mutation: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()>;
    /// Recheck current authorization at the last write boundary. The owner
    /// retains its revocation/risk/commit reservation in this RAII guard until
    /// after commit_transition; Drop releases it on every success/error path.
    fn assert_current(
        &mut self,
        ctx: &ProjectsContext,
        mutation: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()>;
    fn commit_transition(
        &mut self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
        result: &Value,
    ) -> ProjectsResult<()>;
}

/// The synchronous owner callbacks execute under Projects' mutation mutex.
/// They must use the supplied fresh scope and their own native authority stores;
/// recursively opening/mutating Projects from a callback is not supported.
pub fn mutate_with_authority(
    ctx: &ProjectsContext,
    manifest: &Value,
    mutation: &AgentMutation,
    authority: &dyn NativeAgentMutationAuthority,
) -> ProjectsResult<Value> {
    let edits = mutation
        .files
        .iter()
        .map(|f| {
            (
                f.relative_path.clone(),
                f.content.clone(),
                f.expected_previous_content_sha256.clone(),
            )
        })
        .collect();
    super::apply_mutation_authorized(
        ctx,
        manifest,
        &mutation.source,
        &mutation.actor,
        &mutation.summary,
        edits,
        mutation.turn_id.as_deref(),
        &mutation.source_label,
        Some(authority),
    )
}
pub(super) fn project_path(raw: &str) -> ProjectsResult<String> {
    match super::tree::readable(raw) {
        Ok(path) => Ok(path),
        Err(error) if error.code == "protected_workspace_path" => {
            let path = super::tree::normalize(raw);
            if super::tree::normalize(raw.trim())
                .split('/')
                .any(|segment| {
                    [".git", ".creator", ".codex-run"].contains(&segment.to_lowercase().as_str())
                })
            {
                return Err(ProjectsError::new(403,"",format!("Internal workspace state files (.git/, .creator/, .codex-run/) cannot be mutated as project files. Path: {path}")));
            }
            Ok(path)
        }
        Err(error) => Err(error),
    }
}
pub(super) fn ensure_scope(
    guard: &dyn NativeAgentMutationReservation,
    scope: &AgentMutationScope,
) -> ProjectsResult<()> {
    if guard.scope() != scope {
        return Err(ProjectsError::new(403,"agent_mutation_authority_mismatch","authority.denied: native Agent mutation authority does not match the exact manifest, actor, source, turn and file intents."));
    }
    Ok(())
}
pub(super) fn commit_with_proof(
    ctx: &ProjectsContext,
    scope: &AgentMutationScope,
    guard: &mut dyn NativeAgentMutationReservation,
    result: Value,
) -> ProjectsResult<Value> {
    if let Err(mut error) = guard.commit_transition(ctx, scope, &result) {
        let mut details = error
            .details
            .take()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        details.insert("durableMutation".into(),serde_json::json!({"workspaceId":scope.workspace_id,"createdAt":result["createdAt"],"fileChanges":result["fileChanges"],"mutationReceipt":result["mutationReceipt"]}));
        error.details = Some(Value::Object(details));
        return Err(error);
    }
    Ok(result)
}

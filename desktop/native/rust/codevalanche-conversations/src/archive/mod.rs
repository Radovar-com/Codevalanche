//! App Archive orchestration. Evidence and lifecycle remain with their native owners.
pub mod census;
pub mod cli_copies;
pub mod deletion;
pub mod elsewhere;
pub mod erase;
pub mod http;
pub mod sweep;
use crate::{imports::wire, Context, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub const PROJECTLESS_SCOPE: &str = "codevalanche:projectless-tasks";

pub trait Admission {
    fn check_current(&self) -> Result<()>;
}
/// The runtime supplies reservations, occupancy and prompt queues; unknown state is a refusal.
pub trait ArchiveEvidence: Send + Sync {
    fn reserve(
        &self,
        ctx: &Context,
        workspace_id: &str,
        conversation_id: &str,
    ) -> Result<Box<dyn Admission>>;
    fn active_conversation_ids(&self, ctx: &Context, manifest: &Value) -> Result<Vec<String>>;
    fn queued_conversation_ids(
        &self,
        ctx: &Context,
        manifest: &Value,
        ids: &[String],
    ) -> Result<Vec<String>>;
    fn remove_purged_queue(
        &self,
        ctx: &Context,
        manifest: &Value,
        conversation_id: &str,
    ) -> Result<()>;
    /// A conversation deleted from the archive has been erased: what its
    /// other owners keep of it follows (the agent journal's text, the AI
    /// tool's own record), as after Delete chat. Best effort, never a refusal.
    fn erased(&self, _ctx: &Context, _workspace_id: &str, _conversation_id: &str) {}
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSettings {
    pub auto_archive_inactive_conversations: bool,
    pub archive_after_days: u32,
}
impl Default for ArchiveSettings {
    fn default() -> Self {
        Self {
            auto_archive_inactive_conversations: false,
            archive_after_days: 7,
        }
    }
}
#[derive(Clone, Debug, Default)]
pub struct AutomationRun {
    pub automation_id: String,
    pub conversation_id: Option<String>,
    pub kind: Option<String>,
    pub waiting_review: bool,
    pub pending_diff_approval: bool,
}
/// The settings and automation authorities supply their current evidence.
pub trait ArchivePolicy: Send + Sync {
    fn settings(&self, ctx: &Context) -> Result<ArchiveSettings>;
    fn automation_runs(&self, ctx: &Context, manifest: &Value) -> Result<Vec<AutomationRun>>;
}
pub struct UnavailableArchiveOwners;
fn unavailable(owner: &str) -> Error {
    Error::new(
        503,
        "native_owner_unavailable",
        format!("{owner} native archive owner unavailable."),
    )
}
impl ArchiveEvidence for UnavailableArchiveOwners {
    fn reserve(&self, _: &Context, _: &str, _: &str) -> Result<Box<dyn Admission>> {
        Err(unavailable("Conversation admission"))
    }
    fn active_conversation_ids(&self, _: &Context, _: &Value) -> Result<Vec<String>> {
        Err(unavailable("Run evidence"))
    }
    fn queued_conversation_ids(&self, _: &Context, _: &Value, _: &[String]) -> Result<Vec<String>> {
        Err(unavailable("Prompt queue"))
    }
    fn remove_purged_queue(&self, _: &Context, _: &Value, _: &str) -> Result<()> {
        Err(unavailable("Prompt queue"))
    }
}
impl ArchivePolicy for UnavailableArchiveOwners {
    fn settings(&self, _: &Context) -> Result<ArchiveSettings> {
        Err(unavailable("Archive settings"))
    }
    fn automation_runs(&self, _: &Context, _: &Value) -> Result<Vec<AutomationRun>> {
        Err(unavailable("Automation"))
    }
}

pub fn workspaces(ctx: &Context) -> Result<Value> {
    wire::value(&project_rows(ctx)?)
}
fn project_rows(ctx: &Context) -> Result<wire::Projects> {
    let (projects, unlisted) = census::rows(ctx)?;
    Ok(wire::Projects { ok: wire::Success, projects, unlisted })
}
pub fn delete_removed(
    ctx: &Context,
    ids: &[String],
    automation: &dyn codevalanche_projects::registry::ProjectAutomationService,
    lifecycle: &dyn codevalanche_projects::registry::ProjectLifecycleService,
) -> Result<Value> {
    wire::value(&remove_rows(ctx, ids, automation, lifecycle)?)
}
fn remove_rows(
    ctx: &Context, ids: &[String],
    automation: &dyn codevalanche_projects::registry::ProjectAutomationService,
    lifecycle: &dyn codevalanche_projects::registry::ProjectLifecycleService,
) -> Result<wire::DeletedProjects> {
    let mut unique = std::collections::HashSet::new();
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    for id in ids {
        if !unique.insert(id) {
            continue;
        }
        match codevalanche_projects::registry::delete_removed_with_services(
            &ctx.projects,
            id,
            automation,
            lifecycle,
        ) {
            Ok(_) => deleted.push(id.clone()),
            Err(e) => {
                let reason = e.code.strip_prefix("project_delete_").unwrap_or("error");
                failed.push(wire::ProjectFailure { workspace_id: id.clone(), reason: reason.into() });
            }
        }
    }
    Ok(wire::DeletedProjects { ok: wire::Success, deleted, failed })
}

#[cfg(test)]
mod durability_tests;
mod erase_attachments;
mod pending;

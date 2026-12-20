//! FN-7 L7a: the automation beat's archive pass, natively
//! (`reconcileShippedArchive` in `codevalancheDesktopAutomationBeatService.ts`,
//! `reconcileCodevalancheDesktopArchive` in `codevalancheDesktopArchiveReconciler.ts`).
//!
//! The plan is FN-4's sweep (`archive::sweep::build`) over FN-7's archive
//! settings and automation ledger (`owners::Fn7ArchivePolicy`) and FN-3's
//! run, queue and admission evidence (`RuntimeArchiveEvidence`). Nothing is
//! archived while the setting is off or a project could not be evaluated.
//! Each eligible conversation, as Node does it: the queue held with
//! `refuseHeldWork` (a prompt queued since the plan refuses it), the fenced
//! update (`archived`, `auto_inactive`, the inactive days, the projectless
//! origin, `expectedUpdatedAt`), then its wake-ups cancelled
//! (`agents_tools_wake::cancel_conversation`, through FN-4's mutation owner).
use codevalanche_conversations::archive::{sweep, ArchiveEvidence, ArchivePolicy};
use codevalanche_conversations::services::ConversationMutation;
use codevalanche_desktop_domain_api::automations::{self as domain, AdmittedContext, DomainError};
use codevalanche_projects::ProjectsContext;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

/// One archive attempt (`CodevalancheArchiveSweepOutcome`).
#[derive(Clone, Debug)]
pub struct Outcome {
    pub entry: sweep::Eligible,
    pub error: Option<String>,
}

/// `summarizeCodevalancheArchiveSweep`.
pub fn summarize(threshold_days: u32, outcomes: &[Outcome]) -> Value {
    let archived: Vec<&Outcome> = outcomes.iter().filter(|o| o.error.is_none()).collect();
    let failed: Vec<&Outcome> = outcomes.iter().filter(|o| o.error.is_some()).collect();
    let projects: HashSet<&str> = archived.iter().map(|o| o.entry.workspace_id.as_str()).collect();
    json!({
        "archivedCount": archived.len(),
        "failedCount": failed.len(),
        "thresholdDays": threshold_days,
        "projectCount": projects.len(),
        "reversible": !archived.is_empty(),
        "undo": archived.iter().map(|o| json!({"workspaceId": o.entry.workspace_id, "conversationId": o.entry.conversation_id})).collect::<Vec<_>>(),
        "failures": failed.iter().map(|o| json!({"conversationId": o.entry.conversation_id, "title": o.entry.title, "error": o.error.as_deref().unwrap_or("unknown")})).collect::<Vec<_>>(),
    })
}

/// The collaborators of one pass.
pub struct Archiver {
    pub policy: Arc<dyn ArchivePolicy>,
    pub evidence: Arc<dyn ArchiveEvidence>,
    pub mutation: Arc<dyn ConversationMutation>,
}

fn refused(error: codevalanche_conversations::Error) -> DomainError {
    DomainError::new(if error.status >= 400 { error.status } else { 503 }, if error.code.is_empty() { "archive_reconcile_failed".to_owned() } else { error.code })
}

impl Archiver {
    /// The archive of one eligible entry (the `archive` callback of `reconcileShippedArchive`).
    fn archive(&self, ctx: &codevalanche_conversations::Context, entry: &sweep::Eligible) -> codevalanche_conversations::Result<()> {
        let _held = self.mutation.reserve(ctx, &entry.workspace_id, &entry.conversation_id, "conversation-archived", true)?;
        codevalanche_conversations::conversations::update(
            ctx,
            &entry.workspace_id,
            &entry.conversation_id,
            &json!({
                "archived": true,
                "archiveReason": "auto_inactive",
                "archiveInactiveDays": entry.inactive_days,
                "archiveOriginProjectless": entry.projectless,
                "expectedUpdatedAt": entry.expected_updated_at,
            }),
        )?;
        // W6 item 17: an archived conversation's wake-ups and monitors go with it.
        let _ = self.mutation.retire_retained_and_cancel_wakes(ctx, &entry.workspace_id, &entry.conversation_id);
        Ok(())
    }
    /// `reconcileCodevalancheDesktopArchive`: `{plan, unevaluatedWorkspaceIds, summary}`.
    pub fn reconcile(&self, ctx: &codevalanche_conversations::Context) -> domain::Result<Value> {
        // What a permanent delete had to leave (a folder Windows kept locked) is erased here, on the beat.
        let _ = codevalanche_conversations::archive::erase::retry_pending(ctx);
        let settings = self.policy.settings(ctx).map_err(refused)?;
        let (plan, unevaluated) = sweep::build(ctx, &settings, &*self.evidence, &*self.policy).map_err(refused)?;
        let mut outcomes = Vec::new();
        if settings.auto_archive_inactive_conversations && unevaluated.is_empty() {
            for entry in &plan.eligible {
                let error = self.archive(ctx, entry).err().map(|error| error.message);
                outcomes.push(Outcome { entry: entry.clone(), error });
            }
        }
        Ok(json!({
            "plan": plan,
            "unevaluatedWorkspaceIds": unevaluated,
            "summary": summarize(plan.threshold_days, &outcomes),
        }))
    }
}

/// The scheduler identity's conversations context at the beat's instant.
pub fn context(base: &ProjectsContext, admitted: &AdmittedContext, now_ms: i64) -> codevalanche_conversations::Context {
    let mut projects = super::agents_automations::agent_context(base, admitted, "req_automation_archive").projects;
    projects.now = super::agents_owners_computer::iso(now_ms);
    codevalanche_conversations::Context::new(projects)
}

/// The owner's `reconcile_archive`. Without archive settings the pass
/// refuses (Node's beat throws when it cannot load them).
pub fn reconciler(
    values: &BTreeMap<String, String>,
    base: ProjectsContext,
) -> Box<dyn Fn(&AdmittedContext, i64) -> domain::Result<Value> + Send + Sync> {
    let policy = super::owners::archive_policy(values).map(|policy| Arc::new(policy) as Arc<dyn ArchivePolicy>);
    let wake_store = super::agents_owners_quota::user_data(values);
    Box::new(move |admitted, now_ms| {
        let policy = policy.clone().ok_or_else(|| DomainError::new(503, "archive_settings_unavailable"))?;
        let archiver = Archiver {
            policy,
            evidence: Arc::new(super::fn4_archive_evidence::RuntimeArchiveEvidence),
            mutation: Arc::new(super::fn4_conversation_mutation::RuntimeConversationMutation { wake_store: wake_store.clone() }),
        };
        archiver.reconcile(&context(&base, admitted, now_ms))
    })
}

#[cfg(test)]
#[path = "agents_automations_archive_tests.rs"]
mod tests;

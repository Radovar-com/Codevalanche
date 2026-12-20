//! FN-4's archive evidence (`archive::ArchiveEvidence`) from FN-3's live
//! owners: the conversation run admission lock, the legacy driver markers and
//! the native run journal, and the prompt-queue ledgers.
//!
//! The incumbents, cited per item (`workspaceArchiveDeletion.ts`, the
//! sweep-plan route):
//! - reserve: `withWorkspaceConversationRunAdmissionLock`, the same key the
//!   run admission takes (`ConversationRunAdmission`);
//! - active: `listCodevalancheWorkspaceActiveAgentRuns` (driver markers) and
//!   `resolveCodevalancheDesktopPromptQueueRunOccupancy` (a nonterminal or
//!   degraded run of the journal in that workspace). Node asks the journal only
//!   on deletion; here both readers answer both callers, so the sweep also
//!   skips a conversation a native run still owns (Node's markers never see
//!   one) and a deletion refuses it the same way;
//! - queued: `listWorkspaceConversationIdsHoldingQueuedPrompts` (canonical
//!   ledger present, then rows of both spellings). Deletion asks it too, so a
//!   purge also refuses while prompts wait (Node's purge does not ask);
//! - purge: `removeWorkspacePromptQueueOfPurgedConversation`, both spellings,
//!   each under its own ledger lock.
//! The journal is the composed runtime's (`agents_owners_host::bound_store`):
//! until it is bound every read refuses, never answering an empty set.
use super::agents_owners_host::{bound_store, ConversationRunAdmission, ConversationRunAdmissionGuard};
use codevalanche_agent_runtime::workspace::{queue_ledger_files as files, queue_work_index};
use codevalanche_conversations::{
    archive::{Admission, ArchiveEvidence},
    Context, Error, Result,
};
use serde_json::Value;

fn agent(error: codevalanche_agent_runtime::AgentError) -> Error {
    Error::new(error.status, &error.code, &error.message)
}
fn unreadable(code: &str) -> Error {
    Error::new(503, "native_owner_unavailable", code)
}

struct Reservation {
    _guard: ConversationRunAdmissionGuard,
}
impl Admission for Reservation {
    /// The lock is held for the reservation's lifetime; nothing revokes it.
    fn check_current(&self) -> Result<()> {
        Ok(())
    }
}

pub struct RuntimeArchiveEvidence;

/// `local:<root>` as the run's workspace records it.
fn same_workspace(state: &Value, manifest: &Value) -> bool {
    let workspace = &state["workspace"];
    let id = manifest["id"].as_str().unwrap_or("");
    let root = manifest["rootDir"].as_str().unwrap_or("");
    (!id.is_empty() && workspace["id"] == id)
        || (!root.is_empty() && workspace["rootRef"].as_str() == Some(&format!("local:{root}")))
}
/// `hasCodevalancheAgentRunStatusCapability(status, "terminal")`, failing closed.
fn holds(state: &Value) -> bool {
    state["degradedEvents"].as_array().is_none_or(|events| !events.is_empty())
        || !matches!(state["status"].as_str(), Some("finished" | "failed" | "cancelled"))
}
/// The run's chat, if it names one. A run without a chat id holds no chat
/// (the General chat, "default", is retired) and has no prompt queue.
fn conversation_of(state: &Value) -> Option<String> {
    state["workspace"]["conversationId"].as_str().map(str::trim).filter(|id| !id.is_empty()).map(str::to_owned)
}
fn ledgers(conversation_id: &str) -> Result<(String, [String; 2])> {
    let canonical = files::normalize_conversation_id(conversation_id).map_err(|code| unreadable(&code))?;
    let hashed = files::path_segment(&canonical).map_err(|code| unreadable(&code))?;
    let legacy = files::legacy_segment(&canonical);
    Ok((
        format!("{hashed}.json"),
        [format!(".creator/prompt-queues/{hashed}.json"), format!(".creator/prompt-queues/{legacy}.json")],
    ))
}
/// `ledger.readDocument(...).rows.length`; no file (or a blank one) is none.
fn rows(root: &std::path::Path, relative: &str) -> Result<usize> {
    let path = codevalanche_projects::fs::checked_path(root, relative, false)?;
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(_) => return Err(unreadable("workspace_prompt_queue_unreadable")),
    };
    if text.trim().is_empty() {
        return Ok(0);
    }
    let doc: Value = serde_json::from_str(&text).map_err(|_| unreadable("workspace_prompt_queue_invalid"))?;
    doc["rows"]
        .as_array()
        .map(Vec::len)
        .ok_or_else(|| unreadable("workspace_prompt_queue_invalid"))
}

impl ArchiveEvidence for RuntimeArchiveEvidence {
    fn reserve(&self, ctx: &Context, workspace_id: &str, conversation_id: &str) -> Result<Box<dyn Admission>> {
        // The journal's owner must be live before anything is admitted.
        bound_store().ok_or_else(|| unreadable("native_run_journal_unbound"))?;
        let key = ConversationRunAdmission::key(&ctx.projects.tenant_id, workspace_id, conversation_id);
        let guard = ConversationRunAdmission::shared().acquire(key).map_err(agent)?;
        Ok(Box::new(Reservation { _guard: guard }))
    }
    fn active_conversation_ids(&self, ctx: &Context, manifest: &Value) -> Result<Vec<String>> {
        let store = bound_store().ok_or_else(|| unreadable("native_run_journal_unbound"))?;
        let mut ids = codevalanche_projects::readiness::list_active_runs(&ctx.projects, manifest)?
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|run| run["conversationId"].as_str().map(str::trim).filter(|id| !id.is_empty()).map(str::to_owned))
            .collect::<Vec<_>>();
        // Borrowed, never copied: copying every run's state here ran 1.1.77.2
        // out of memory (28 Nov 2026).
        store
            .for_each_listed_run_header(|state| {
                if same_workspace(state, manifest) && holds(state) {
                    ids.extend(conversation_of(state));
                }
            })
            .map_err(agent)?;
        ids.sort();
        ids.dedup();
        Ok(ids)
    }
    fn queued_conversation_ids(&self, ctx: &Context, manifest: &Value, ids: &[String]) -> Result<Vec<String>> {
        let root = ctx.projects.metadata_root(manifest)?;
        let Some(present) = files::presence(&files::directory(&root)).map_err(|_| unreadable("workspace_prompt_queue_unreadable"))?
        else {
            return Ok(vec![]);
        };
        let mut holding = vec![];
        for id in ids {
            let (name, relative) = ledgers(id)?;
            if !present.contains(&name) {
                continue;
            }
            if rows(&root, &relative[0])? + rows(&root, &relative[1])? > 0 {
                holding.push(id.clone());
            }
        }
        Ok(holding)
    }
    fn erased(&self, ctx: &Context, workspace_id: &str, conversation_id: &str) {
        super::fn4_conversation_mutation::forget_elsewhere(ctx, workspace_id, conversation_id);
    }
    fn remove_purged_queue(&self, ctx: &Context, manifest: &Value, conversation_id: &str) -> Result<()> {
        let root = ctx.projects.metadata_root(manifest)?;
        let (_, relative) = ledgers(conversation_id)?;
        let canonical = files::normalize_conversation_id(conversation_id).map_err(|code| unreadable(&code))?;
        let mut outcome = Ok(());
        for relative in relative {
            let path = codevalanche_projects::fs::checked_path(&root, &relative, false)?;
            if !path.exists() {
                continue;
            }
            let removed = (|| -> Result<()> {
                let lease = codevalanche_projects::files::lease::DirectoryLease::ledger(
                    &ctx.projects,
                    &root,
                    &format!("{relative}.lock"),
                    "codevalanche_workspace_ledger_lock_timeout",
                )?;
                match std::fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => return Err(unreadable("workspace_prompt_queue_remove_failed")),
                }
                lease.finish()?;
                Ok(())
            })();
            outcome = outcome.and(removed);
        }
        queue_work_index::record_mutation(manifest["id"].as_str(), manifest["rootDir"].as_str(), &canonical);
        outcome
    }
}

#[cfg(test)]
#[path = "fn4_archive_evidence_tests.rs"]
mod tests;

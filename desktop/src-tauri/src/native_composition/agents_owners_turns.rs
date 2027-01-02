//! FN-3's `workspace.turns` owner: what `agent-turns` (the turn's Undo and
//! Redo) needs beyond the native turn journal, ported from
//! `requestAgentTurnJournal` (`lib/desktop/agentTurnJournal.ts`) for the
//! `list`, `undo` and `redo` actions the route sends.
//!
//! - Undo/Redo (`prepare_mutation`): never stops a writer. The journal
//!   recovers the active turns whose owner process is gone, read through
//!   `DesktopLifecycleHost`'s recovery guard over the one `DesktopRunHost`.
//!   The route then undoes or redoes through the journal itself, which
//!   refuses while a turn is still active.
//!
//! The host is the run host's own late binding (`agents_owners_host::bound_host`): until then
//! every call refuses as Node does without its native host
//! (`turn_native_host_unavailable`, answered 503 "Turn journal is unavailable.").
use crate::commands::authorities::update::fn3::{DesktopLifecycleHost, DesktopRunHost, NativeProjectEffects};
use codevalanche_agent_runtime::runtime::RunScope;
use codevalanche_agent_runtime::workspace::ports::{TurnMutationOwner, TurnRecoveryGuard};
use codevalanche_fs_journal::turn::{TurnRecord, TurnStatus, TurnStore};
use codevalanche_projects::{registry::ProjectLifecycleScope, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::Value;
use std::sync::{Arc, OnceLock};

#[path = "agents_owners_turns_recheck.rs"]
mod recheck;

fn refused(code: &str) -> ProjectsError {
    ProjectsError::new(503, code, code)
}

/// The lifecycle host is built only for its turn primitives here; project
/// deletion's preview and watcher effects belong to the `lifecycle` owner.
struct NoProjectEffects;
impl NativeProjectEffects for NoProjectEffects {
    fn stop_preview_and_watchers(&self, _: &ProjectsContext, _: &ProjectLifecycleScope) -> ProjectsResult<()> {
        Err(refused("turn_owner_project_effects_unowned"))
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
        Err(refused("turn_owner_project_effects_unowned"))
    }
}

pub type HostSource = Arc<dyn Fn() -> Option<Arc<DesktopRunHost>> + Send + Sync>;

/// The route owner over the late-bound host.
pub struct NativeTurnOwner {
    source: HostSource,
    lifecycle: OnceLock<DesktopLifecycleHost>,
}
impl NativeTurnOwner {
    pub fn new(source: HostSource) -> Self {
        Self { source, lifecycle: OnceLock::new() }
    }
    fn lifecycle(&self) -> ProjectsResult<&DesktopLifecycleHost> {
        if let Some(lifecycle) = self.lifecycle.get() {
            return Ok(lifecycle);
        }
        let host = (self.source)().ok_or_else(|| refused("turn_native_host_unavailable"))?;
        Ok(self.lifecycle.get_or_init(|| DesktopLifecycleHost::new(host, Arc::new(NoProjectEffects))))
    }
}

fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

/// Before `undo`/`redo` of one turn: the active turns whose owner is gone are
/// closed, and their files stay as they are. `ownerIsDead`: only a proven
/// absence; uncertainty keeps the owner. No writer is stopped.
pub(crate) fn prepare(
    guard: &dyn TurnRecoveryGuard, store: &TurnStore, now_ms: i64,
    last_sign_ms: impl Fn(&str) -> ProjectsResult<Option<i64>>,
) -> ProjectsResult<()> {
    store.settle_interrupted_restore(now_ms).map_err(|e| refused(e.code.as_str()))?;
    let turns = store.list().map_err(|e| refused(e.code.as_str()))?;
    for turn in turns.iter().filter(|turn| turn.status == TurnStatus::Active) {
        if guard.owner_is_dead(store, turn).unwrap_or(false) {
            store.settle_crashed(turn, now_ms, last_sign_ms(&turn.id)?).map_err(|e| refused(e.code.as_str()))?;
        }
    }
    Ok(())
}

pub(super) fn live_overlap(run_id: &str) -> bool {
    crate::commands::authorities::update::fn3::turn_snapshot_missing(run_id) == Some("folder_held_by_another_turn")
}

/// A deleted or purged conversation can still have events in the journal.
fn conversation_exists(ctx: &ProjectsContext, workspace: &str, conversation: &str) -> bool {
    let chats = codevalanche_conversations::Context::new(ctx.clone());
    codevalanche_conversations::conversations::get(&chats, workspace, conversation).is_ok_and(|row| row.is_some())
}

impl TurnMutationOwner for NativeTurnOwner {
    fn undo_blocked_by_overlap(&self, ctx: &ProjectsContext, manifest: &Value, run_id: &str) -> ProjectsResult<bool> {
        use codevalanche_agent_runtime::workspace::turns::overlap_conversation;
        let Some(journal) = super::agents::composed_journal() else { return Ok(false) };
        let Some(wid) = manifest["id"].as_str() else { return Ok(false) };
        let Some(cid) = overlap_conversation(&journal, ctx, manifest, run_id, live_overlap(run_id))? else { return Ok(false) };
        Ok(conversation_exists(ctx, wid, &cid))
    }
    fn commands_without_undo(&self, ctx: &ProjectsContext, manifest: &Value, run_id: &str, lost: bool) -> ProjectsResult<bool> {
        let Some(journal) = super::agents::composed_journal() else { return Ok(false) };
        let Some(wid) = manifest["id"].as_str() else { return Ok(false) };
        let told = codevalanche_agent_runtime::workspace::turns::commands_conversation(&journal, ctx, manifest, run_id, lost)?;
        Ok(told.is_some_and(|cid| conversation_exists(ctx, wid, &cid)))
    }
    fn undo_unavailable(&self, ctx: &ProjectsContext, manifest: &Value, run_id: &str, lost: bool) -> ProjectsResult<Option<&'static str>> {
        let Some(journal) = super::agents::composed_journal() else { return Ok(None) };
        let Some(wid) = manifest["id"].as_str() else { return Ok(None) };
        let told = codevalanche_agent_runtime::workspace::turns::unavailable_conversation(&journal, ctx, manifest, run_id, lost)?;
        Ok(told.and_then(|(reason, cid)| conversation_exists(ctx, wid, &cid).then_some(reason)))
    }
    fn quiet(&self) -> bool {
        super::agents::composed_runtime().is_some_and(|runtime| runtime.quiet())
    }
    fn copies_settled(&self, root: &std::path::Path, profile: &std::path::Path, room: bool) {
        crate::commands::authorities::update::fn3::first_copies_settled(root, profile, room);
    }
    fn spoke_only(&self, manifest: &Value, run_id: &str) -> bool {
        super::agents::composed_journal()
            .is_some_and(|journal| codevalanche_agent_runtime::workspace::turns::spoke_only(&journal, manifest, run_id))
    }
    fn snapshot_checkout(&self, ctx: &ProjectsContext, manifest: &Value, run_id: &str) -> ProjectsResult<Option<std::path::PathBuf>> {
        if !run_id.starts_with(super::missions::MISSIONS_RUN) {
            return Ok(None);
        }
        let journal = super::agents::composed_journal().ok_or_else(|| refused("turn_native_host_unavailable"))?;
        let events = journal.read_run(run_id).map_err(|_| refused("turn_run_unavailable"))?;
        let Some(event) = events.first().filter(|event| event["kind"] == "run.started") else {
            return Ok(None);
        };
        let workspace = &event["payload"]["workspace"];
        let binding = &event["payload"]["nativeRunBinding"];
        if workspace["id"] != manifest["id"] || binding["tenantId"] != ctx.tenant_id || binding["userId"] != ctx.owner_id {
            return Err(refused("turn_run_scope_mismatch"));
        }
        let conversation_id = workspace["conversationId"].as_str().ok_or_else(|| refused("turn_run_scope_mismatch"))?;
        let scope = RunScope {
            tenant_id: ctx.tenant_id.clone(), actor_id: ctx.owner_id.clone(),
            workspace_id: manifest["id"].as_str().ok_or_else(|| refused("turn_run_scope_mismatch"))?.to_owned(),
            workspace_root: ctx.root(manifest)?, conversation_id: conversation_id.to_owned(),
        };
        match super::missions::recorded_worker_checkout(&scope) {
            // The project may still have the legacy snapshot even after its
            // worker's former checkout was removed.
            Err(error) if error.code == "missions_checkout_invalid" => Ok(None),
            result => result.map_err(|_| refused("turn_worker_checkout_unavailable")),
        }
    }
    fn reserve_recovery<'a>(&'a self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Box<dyn TurnRecoveryGuard + 'a>> {
        self.lifecycle()?.reserve_recovery(ctx, manifest)
    }
    fn last_sign_ms(&self, turn_id: &str) -> ProjectsResult<Option<i64>> {
        let journal = super::agents::composed_journal().ok_or_else(|| refused("turn_native_host_unavailable"))?;
        codevalanche_agent_runtime::workspace::turns::last_sign_ms(&journal, turn_id).map_err(|_| refused("turn_run_unavailable"))
    }
    fn recheck(&self, ctx: &ProjectsContext, manifest: &Value, run_id: &str, store: &TurnStore, record: &TurnRecord, folder: &std::path::Path) -> ProjectsResult<Option<(bool, Vec<String>)>> {
        let Some(journal) = super::agents::composed_journal() else { return Ok(None) };
        let steps = || codevalanche_agent_runtime::steps::run_steps_for_search(&journal, run_id).ok().flatten();
        Ok(recheck::recheck(&ctx.profile_dir, &manifest["id"], store, record, folder, now_ms(), steps))
    }
    fn prepare_mutation(&self, ctx: &ProjectsContext, manifest: &Value, store: &TurnStore, _turn_id: &str) -> ProjectsResult<()> {
        ctx.authorize_workspace(manifest, "workspace.edit")?;
        let guard = self.lifecycle()?.reserve_recovery(ctx, manifest)?;
        prepare(guard.as_ref(), store, now_ms(), |turn| self.last_sign_ms(turn))
    }
}

/// The `workspace.turns` slot over the late-bound run host.
pub fn turns_owner() -> Arc<dyn TurnMutationOwner> {
    Arc::new(NativeTurnOwner::new(Arc::new(|| super::agents_owners_host::bound_host().ok())))
}

#[cfg(test)]
#[path = "agents_owners_turns_tests.rs"]
mod tests;

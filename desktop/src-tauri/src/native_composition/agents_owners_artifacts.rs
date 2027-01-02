//! FN-3's run artifacts: write-safety closure, the turn diff and the Undo /
//! mutation-audit evidence, over the native turn custody the run host holds.
//!
//! What is native here, and what is stated instead of guessed:
//! - Closure is real: `close_write_safety` closes the run's fs-journal turn
//!   through the bound `DesktopRunHost` (every writer proved closed, custody
//!   authorized, the turn finished) and fails exactly when that fails; a
//!   retained (parked) writer is observed without closing its interval.
//! - The write-safety REPORT is the incumbent's git-baseline guard
//!   (`codevalancheDesktopWorkspaceWriteSafety.ts`), ported in
//!   `agents_owners_write_safety.rs`: the baseline is taken when the turn
//!   snapshot begins and compared once the turn is closed. A run with no
//!   baseline (not a git workspace, or the reading failed) answers the
//!   incumbent's unobserved report (`baselineCaptured: false`), claiming
//!   nothing, so readers never print "No files changed" over it.
//! - The turn diff is the incumbent's per-run baseline idea
//!   (`_runtimeWorkspaceDiff.ts`: only what THIS turn changed, a file dirty at
//!   turn start diffed from its turn-start bytes, created files included up to
//!   256 sections, the rest named in `omittedCreatedPaths`) read from the
//!   native turn snapshot itself: fs-journal captured the before tree under
//!   custody before the CLI launched and the after tree at closure, so both
//!   sides come from its blob store (`open_contents`), rendered in `git diff`
//!   format (`agents_owners_artifacts_diff.rs`). The turn snapshot honours
//!   `.gitignore` and skips `.git`, as `git status` does. When the snapshot
//!   cannot be read, `read_diff` refuses and the runtime keeps the answer with
//!   an `unavailable` diff and a diagnostic (`readExternalAgentDiffKeepingTheAnswer`).
//! - The typed Undo preimage is read from the same turn snapshot
//!   (`agents_owners_artifacts_undo.rs`); the runtime records it in the
//!   workspace operation history before the transcript row
//!   (`workspace::undo_record`), which the settlement readback then checks.
//! - The mutation audit is the run's observation window over this diff
//!   (`agents_owners_mutation_audit.rs`); a window that cannot attribute the
//!   diff to this run alone turns the preimage into its unavailable marker.
use super::agents_owners_host::bound_host;
use super::agents_owners_mutation_audit as audit;
use super::agents_owners_write_safety as write_safety;
use codevalanche_agent_runtime::{
    runtime::{MutationEvidence, NativeRunArtifacts, RunScope},
    workspace::turns::turn_id,
    AgentContext, AgentError, AgentResult,
};
use codevalanche_fs_journal::turn::{contents::TurnChangeContents, TurnStore};
use serde_json::{json, Value};
use std::path::Path;

/// Each side of a changed file is read up to this many bytes; a larger one is
/// shown as a binary change rather than read.
const MAX_SIDE_BYTES: u64 = 8 * 1024 * 1024;

/// `UNOBSERVED` in `codevalancheDesktopWorkspaceWriteSafety.ts`, key order kept.
pub fn unobserved_write_safety() -> Value {
    json!({
        "format": "codevalanche.external_agent.workspace_write_safety.v1",
        "baselineCaptured": false,
        "headMovedDuringRun": false,
        "createdPaths": [],
        "rewrittenPaths": [],
        "restoredEmptiedPaths": [],
        "unrestoredEmptiedPaths": [],
        "deletedPaths": [],
        "deletedTrackedPaths": [],
        "unobservedIgnoredPaths": [],
    })
}

/// The diff reader's refusal; its message is what the runtime's diagnostic
/// evidence quotes ("External agent diff unavailable: <message>").
pub fn diff_unavailable() -> AgentError {
    AgentError::new(
        503,
        "native_run_diff_unavailable",
        "the native turn snapshot could not be read",
    )
}

/// The run's turn diff from the native turn snapshot under `state_base` (the
/// profile the run host keeps its turns in).
#[cfg(test)]
pub fn turn_diff(state_base: &Path, workspace_root: &Path, run_id: &str) -> AgentResult<Value> {
    turn_diff_at(state_base, workspace_root, workspace_root, run_id)
}

fn turn_diff_at(state_base: &Path, workspace_root: &Path, snapshot_root: &Path, run_id: &str) -> AgentResult<Value> {
    let turns = TurnStore::open(snapshot_root, state_base).map_err(|_| diff_unavailable())?;
    let reader = turns.open_contents(&turn_id(run_id), MAX_SIDE_BYTES).map_err(|_| diff_unavailable())?;
    let prefix = project_prefix(workspace_root, snapshot_root)?;
    let rendered = diff::try_render(reader.entries().map(|result| {
        let mut row = result.map_err(|_| diff_unavailable())?;
        rebase(&mut row, prefix)?;
        Ok::<_, AgentError>(row)
    }))?;
    let mut artifact = json!({"artifactId":"diff_external_agent","format":"unified_diff"});
    artifact["content"] = Value::String(rendered.content);
    if !rendered.omitted_created_paths.is_empty() {
        artifact["omittedCreatedPaths"] = json!(rendered.omitted_created_paths);
    }
    Ok(artifact)
}

/// The run's typed Undo preimage from the same native turn snapshot as its diff.
#[cfg(test)]
pub fn turn_undo_preimage(state_base: &Path, workspace_root: &Path, run_id: &str) -> Option<Value> {
    turn_undo_preimage_at(state_base, workspace_root, workspace_root, run_id)
}

fn turn_undo_preimage_at(state_base: &Path, workspace_root: &Path, snapshot_root: &Path, run_id: &str) -> Option<Value> {
    let turns = TurnStore::open(snapshot_root, state_base).ok()?;
    let reader = turns.open_contents(&turn_id(run_id), MAX_SIDE_BYTES).ok()?;
    let prefix = project_prefix(workspace_root, snapshot_root).ok()?;
    let mut changes = reader.descriptions().ok()?;
    for row in &mut changes {
        rebase(row, prefix).ok()?;
    }
    undo::undo_preimage(&changes, &reader)
}

/// File actions and the operation history address the project root.
fn project_prefix<'a>(workspace_root: &Path, snapshot_root: &'a Path) -> AgentResult<&'a Path> {
    if snapshot_root == workspace_root {
        return Ok(Path::new(""));
    }
    let canonical_root = dunce::canonicalize(workspace_root).map_err(|_| diff_unavailable())?;
    snapshot_root.strip_prefix(canonical_root).map_err(|_| diff_unavailable())
}

fn rebase(row: &mut TurnChangeContents, prefix: &Path) -> AgentResult<()> {
    for path in std::iter::once(&mut row.change.path).chain(row.change.from_path.iter_mut()) {
        codevalanche_fs_journal::paths::SafeRelPath::parse(&*path).map_err(|_| diff_unavailable())?;
        if !prefix.as_os_str().is_empty() {
            *path = prefix.join(&*path);
            codevalanche_fs_journal::paths::SafeRelPath::parse(&*path).map_err(|_| diff_unavailable())?;
        }
    }
    Ok(())
}

fn record_file_scope(ctx:&AgentContext, scope:&RunScope, run_id:&str, closed:&Value) {
    if !closed["changes"].as_array().is_some_and(|rows|rows.iter().any(|r|r["path"].as_str().is_some_and(codevalanche_projects::pages::is_result_file))){return;}
    let Ok(root)=bound_host().and_then(|host|host.snapshot_root(ctx,scope,run_id)) else{return};
    if let Err(e)=codevalanche_projects::pages::record_file_scopes(&ctx.projects,&scope.workspace_id,&scope.conversation_id,run_id,&root,closed) {
        eprintln!("[codevalanche] The place of a result could not be recorded: {}",e.message);
    }
}

/// The run's turn record once its files are captured, also while its CLI stays alive.
/// `snapshot_root` proves the run is the caller's own.
fn captured_turn(ctx: &AgentContext, scope: &RunScope, run_id: &str) -> Option<Value> {
    use codevalanche_fs_journal::turn::{TurnStatus, TurnStore};
    let root = bound_host().ok()?.snapshot_root(ctx, scope, run_id).ok()?;
    let id = codevalanche_agent_runtime::workspace::turns::turn_id(run_id);
    let turns = TurnStore::open(&root, &ctx.projects.profile_dir).ok()?;
    let turn = turns.list().ok()?.into_iter().find(|turn| turn.id == id)?;
    (turn.status == TurnStatus::Complete).then(|| serde_json::to_value(turn).ok())?
}

pub struct NativeTurnArtifacts;
impl NativeRunArtifacts for NativeTurnArtifacts {
    fn undo_blocked_by_overlap(&self, run_id: &str) -> bool {
        super::agents_owners_turns::live_overlap(run_id)
    }
    fn undo_snapshot_missing(&self, run_id: &str) -> bool {
        crate::commands::authorities::update::fn3::turn_snapshot_missing(run_id) == Some("folder_too_large")
    }
    fn undo_copies_going_on(&self, run_id: &str) -> Option<bool> {
        match crate::commands::authorities::update::fn3::turn_snapshot_missing(run_id) {
            Some("folder_copies_begun") => Some(true),
            Some("folder_copies_going_on") => Some(false),
            _ => None,
        }
    }
    fn undo_copies_told(&self, run_id: &str) {
        crate::commands::authorities::update::fn3::first_copies_told(run_id);
    }
    fn undo_snapshot_not_begun(&self, run_id: &str) -> bool {
        crate::commands::authorities::update::fn3::turn_snapshot_missing(run_id) == Some("not_begun")
    }
    fn observe_retained_write_safety(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
    ) -> AgentResult<Option<Value>> {
        // A writer still running keeps its baseline for the closure that
        // follows; a turn proved closed is reported like any other.
        Ok(bound_host()?
            .observe_retained_turn(ctx, scope, run_id)?
            .map(|closed| {record_file_scope(ctx,scope,run_id,&closed);write_safety::finish_for_run(run_id)}))
    }
    fn close_write_safety(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) -> AgentResult<Value> {
        let closed=bound_host()?.close_write_safety(ctx, scope, run_id)?;
        record_file_scope(ctx,scope,run_id,&closed);
        Ok(write_safety::finish_for_run(run_id))
    }
    /// The usual end of a chat's turn: the CLI waits for the next message, so neither
    /// closure above ever sees it. Its results belong in the list now.
    fn kept_turn_captured(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) {
        if let Some(turn) = captured_turn(ctx, scope, run_id) {
            record_file_scope(ctx, scope, run_id, &turn);
        }
    }
    fn read_diff(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) -> AgentResult<Value> {
        // The host admitted this run only with the caller's profile as its
        // turn-state base (`DesktopRunHost::check`).
        let snapshot_root = bound_host()?.snapshot_root(ctx, scope, run_id)?;
        turn_diff_at(&ctx.projects.profile_dir, &scope.workspace_root, &snapshot_root, run_id)
    }
    fn read_kept_diff(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) -> Option<Value> {
        // After a restart no host holds the run: its snapshot is the project's
        // own, or the worker's checkout.
        let worker = run_id.starts_with(super::missions::MISSIONS_RUN)
            .then(|| super::missions::recorded_worker_checkout(scope).ok().flatten()).flatten();
        std::iter::once(scope.workspace_root.clone()).chain(worker)
            .find_map(|root| turn_diff_at(&ctx.projects.profile_dir, &scope.workspace_root, &root, run_id).ok())
    }
    /// The incumbent's `readUndoPreimage` order: no evidence over an
    /// unavailable diff (`!diffUnavailable`); the audit first, and its
    /// unavailable marker before the real preimage; an unreadable snapshot is
    /// no preimage rather than a failed answer (the incumbent's `.catch`).
    fn read_mutation_evidence(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str, diff: &Value) -> AgentResult<MutationEvidence> {
        let workspace_mutation_audit = audit::read_audit_native(run_id, &scope.workspace_id, &scope.workspace_root, diff);
        let undo_preimage = if diff["unavailable"] == true {
            None
        } else {
            audit::undo_unavailable_marker(run_id)
                .or_else(|| {
                    let root = bound_host().ok()?.snapshot_root(ctx, scope, run_id).ok()?;
                    turn_undo_preimage_at(&ctx.projects.profile_dir, &scope.workspace_root, &root, run_id)
                })
        };
        audit::forget(run_id);
        Ok(MutationEvidence {
            undo_preimage,
            workspace_mutation_audit,
        })
    }
}

#[path = "agents_owners_artifacts_diff.rs"]
pub mod diff;
#[path = "agents_owners_artifacts_undo.rs"]
pub mod undo;
#[cfg(test)]
#[path = "agents_owners_artifacts_tests.rs"]
mod tests;

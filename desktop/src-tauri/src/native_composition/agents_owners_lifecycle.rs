//! FN-3's `lifecycle`, `checkpoint` and `run_preparation` owners, each bound
//! late to the live owner it reads.
//!
//! - lifecycle: `DesktopLifecycleHost` (project and mutation reservations,
//!   liveness, stop and closure proof over `DesktopRunHost`) with the shell's
//!   project effects. The host exists only once `register_all` created the
//!   one `UpdateAuthorityImpl` and the runtime composed, so [`bind_run_host`]
//!   is called by the host owner's binding; until then every call refuses as
//!   the absent owner (`native_owner_unavailable`).
//! - checkpoint: the digest-only Agent receipts of the journal this runtime
//!   holds (`runtime::checkpoint_receipts`, Node's
//!   `projectCodevalancheCheckpointAgentRuntimeReceipts`).
//! - run_preparation: Node's `ensureCodevalancheDesktopJournalPrepared`
//!   before Projects reads. The native runtime prepared its journal when it
//!   composed (opened, replayed, verified); preparation is not a new authority,
//!   so the owner only refuses while no runtime holds it.
//!
//! Project effects at deletion (`app/api/codevalanche/workspaces/[id]`
//! quiesce): FN-6's preview stop, failures ignored as Node's `.catch`.
//! There is no native tree watcher to release, and retained Claude processes
//! are runtime actors the occupancy check already refuses on.
use crate::commands::authorities::update::fn3::{DesktopLifecycleHost, DesktopRunHost, NativeProjectEffects};
use super::projects::{CheckpointRuntimeOwner, RunPreparationOwner};
use codevalanche_agent_runtime::runtime::{
    checkpoint_receipts,
    lifecycle::{LifecycleNativeHost, NativeMutationGuard, NativeProjectGuard},
    NativeRuntime, RunScope,
};
use codevalanche_projects::{
    files::AgentMutationScope,
    recovery::{RecoveryStopReceipt, StopInventory},
    registry::ProjectLifecycleScope,
    snapshots::CheckpointRuntimeSources,
    ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, RwLock, Weak},
};

fn unavailable() -> ProjectsError {
    ProjectsError::new(503, "native_owner_unavailable", "Native agent owner is unavailable.")
}

// ---- the late bindings --------------------------------------------------

static RUNTIME: RwLock<Option<Weak<NativeRuntime>>> = RwLock::new(None);
static HOST: RwLock<Option<Arc<DesktopRunHost>>> = RwLock::new(None);

/// The composed runtime (from `compose_runtime`).
pub fn bind_runtime(runtime: &Arc<NativeRuntime>) {
    *RUNTIME.write().unwrap_or_else(|p| p.into_inner()) = Some(Arc::downgrade(runtime));
}
fn runtime() -> Option<Arc<NativeRuntime>> {
    RUNTIME.read().unwrap_or_else(|p| p.into_inner()).as_ref()?.upgrade()
}
/// The host owner's `DesktopRunHost`, once bound. First bind wins.
pub fn bind_run_host(host: Arc<DesktopRunHost>) {
    let mut slot = HOST.write().unwrap_or_else(|p| p.into_inner());
    if slot.is_none() {
        *slot = Some(host);
    }
}
fn lifecycle_host() -> ProjectsResult<DesktopLifecycleHost> {
    let host = HOST.read().unwrap_or_else(|p| p.into_inner()).clone().ok_or_else(unavailable)?;
    Ok(DesktopLifecycleHost::new(host, Arc::new(ShellProjectEffects)))
}

// ---- lifecycle ----------------------------------------------------------

/// The runtime's `lifecycle` slot.
pub struct LateLifecycleHost;
impl LifecycleNativeHost for LateLifecycleHost {
    fn reserve_project(&self, ctx: &ProjectsContext, scope: &ProjectLifecycleScope) -> ProjectsResult<Box<dyn NativeProjectGuard>> {
        lifecycle_host()?.reserve_project(ctx, scope)
    }
    fn reserve_mutation(
        &self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
        run: &RunScope,
        binding: &Value,
    ) -> ProjectsResult<Box<dyn NativeMutationGuard>> {
        lifecycle_host()?.reserve_mutation(ctx, scope, run, binding)
    }
    fn liveness(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> ProjectsResult<String> {
        lifecycle_host()?.liveness(ctx, run_id)
    }
    fn changed_files(&self, ctx: &ProjectsContext, root: Option<&str>) -> ProjectsResult<Value> {
        ShellProjectEffects.changed_files(ctx, root)
    }
    fn stop_inventory(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> StopInventory {
        match lifecycle_host() {
            Ok(host) => host.stop_inventory(ctx, run_id),
            Err(error) => StopInventory { scope: None, unavailable_reason: Some(error.code) },
        }
    }
    fn stop_and_prove_closure(&self, ctx: &ProjectsContext, run_id: &str) -> ProjectsResult<RecoveryStopReceipt> {
        lifecycle_host()?.stop_and_prove_closure(ctx, run_id)
    }
}
pub fn lifecycle_owner() -> Arc<dyn LifecycleNativeHost> {
    Arc::new(LateLifecycleHost)
}

/// The project effects deletion and recovery need from the shell.
pub struct ShellProjectEffects;
impl NativeProjectEffects for ShellProjectEffects {
    fn stop_preview_and_watchers(&self, ctx: &ProjectsContext, scope: &ProjectLifecycleScope) -> ProjectsResult<()> {
        // Without FN-6 composed, Node owns the previews: a native deletion
        // could not stop one, so it refuses instead of leaving it running.
        let preview = super::web::preview_stop().ok_or_else(|| {
            ProjectsError::new(503, "native_preview_owner_unavailable", "Native preview owner is unavailable.")
        })?;
        // `stopCodevalancheWorkspacePreview(...).catch(() => null)`.
        let _ = preview.stop_workspace(ctx, &scope.workspace_id);
        Ok(())
    }
    fn changed_files(&self, _ctx: &ProjectsContext, root: Option<&str>) -> ProjectsResult<Value> {
        Ok(recovery_changed_files(root))
    }
}

/// `readCodevalancheRecoveryChangedFiles`: Git's status of the workspace,
/// never "no files changed" when Git could not be read.
pub fn recovery_changed_files(root: Option<&str>) -> Value {
    let Some(root) = root else {
        return json!({"state":"unavailable","reason":"workspace_root_unknown"});
    };
    let root = Path::new(root);
    // `statCodevalancheGitIndex` runs before the status read.
    if codevalanche_projects::git::run(root, &["rev-parse", "--git-path", "index"]).is_err() {
        return read_model_error("index_read_failed");
    }
    let raw = match codevalanche_projects::git::run(
        root,
        &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
    ) {
        Ok(raw) => raw,
        Err(_) => return read_model_error("status_command_failed"),
    };
    match changed_files_from_porcelain(&raw) {
        Ok(files) => json!({"state":"available","files":files}),
        Err(code) => read_model_error(code),
    }
}
/// Node's reason is `codevalanche_git_read_model_<code>: <git output>`; the
/// Git output is internal text and stays out of the answer.
fn read_model_error(code: &str) -> Value {
    json!({"state":"unavailable","reason":format!("codevalanche_git_read_model_{code}")})
}

/// The entries of `parseCodevalancheGitStatusPorcelainV2` (NUL framing),
/// described as `describeChangedFile` does. Headers are skipped (the branch
/// reading is not part of this answer); an unknown record refuses.
pub fn changed_files_from_porcelain(raw: &str) -> Result<Vec<Value>, &'static str> {
    let records: Vec<&str> = raw.split('\0').collect();
    let mut files = Vec::new();
    let mut seen_entry = false;
    let mut index = 0;
    while index < records.len() {
        let record = records[index];
        index += 1;
        if record.is_empty() {
            continue;
        }
        if record.starts_with("# ") {
            if seen_entry {
                return Err("status_header_after_entries");
            }
            continue;
        }
        seen_entry = true;
        let file = if let Some(rest) = record.strip_prefix("1 ") {
            let fields: Vec<&str> = rest.splitn(8, ' ').collect();
            let (Some(xy), Some(path)) = (fields.first(), fields.get(7)) else {
                return Err("status_entry_invalid");
            };
            describe(xy, path)?
        } else if let Some(rest) = record.strip_prefix("2 ") {
            let fields: Vec<&str> = rest.splitn(9, ' ').collect();
            let Some(path) = fields.get(8) else {
                return Err("status_entry_invalid");
            };
            // The origin path is the next NUL record.
            if records.get(index).is_none_or(|origin| origin.is_empty()) {
                return Err("status_rename_origin_missing");
            }
            index += 1;
            json!({"path":path,"change":"renamed"})
        } else if let Some(rest) = record.strip_prefix("u ") {
            let fields: Vec<&str> = rest.splitn(10, ' ').collect();
            let Some(path) = fields.get(9) else {
                return Err("status_entry_invalid");
            };
            json!({"path":path,"change":"modified"})
        } else if let Some(path) = record.strip_prefix("? ") {
            json!({"path":path,"change":"added"})
        } else if record.starts_with("! ") {
            // Ignored paths are not the user's work.
            continue;
        } else {
            return Err("status_entry_unrecognized");
        };
        files.push(file);
    }
    Ok(files)
}
fn describe(xy: &str, path: &str) -> Result<Value, &'static str> {
    if xy.chars().count() != 2 {
        return Err("status_entry_invalid");
    }
    let change = if xy.contains('D') {
        "deleted"
    } else if xy.contains('A') {
        "added"
    } else if xy.contains('M') || xy.contains('T') {
        "modified"
    } else {
        "unknown"
    };
    Ok(json!({"path":path,"change":change}))
}

// ---- checkpoint and run preparation --------------------------------------

/// The runtime's `checkpoint` slot.
pub struct RuntimeCheckpointSources;
impl CheckpointRuntimeOwner for RuntimeCheckpointSources {
    fn checkpoint_runtime_sources(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<CheckpointRuntimeSources> {
        let runtime = runtime().ok_or_else(|| {
            ProjectsError::new(
                503,
                "checkpoint_runtime_sources_unavailable",
                "Checkpoint runtime sources are not available from their native owner.",
            )
        })?;
        sources_for(&runtime, ctx, manifest)
    }
}
/// Node passes `workspace.rootDir` as stored; the resolved root (checked to
/// exist) stands in only when the manifest names none, without Windows'
/// verbatim prefix.
pub(crate) fn sources_for(runtime: &NativeRuntime, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<CheckpointRuntimeSources> {
    let resolved = ctx.root(manifest)?;
    let root = match manifest["rootDir"].as_str().filter(|s| !s.is_empty()) {
        Some(stored) => stored.to_owned(),
        None => dunce::simplified(&resolved).to_string_lossy().into_owned(),
    };
    let receipts = checkpoint_receipts::checkpoint_receipts(&runtime.store, &root)
        .map_err(|error| ProjectsError::new(error.status, error.code, error.message))?;
    Ok(CheckpointRuntimeSources {
        tool_approval: receipts.tool_approval,
        usage_budget: receipts.usage_budget,
        runtime_generation: receipts.runtime_generation,
        mcp_operations: receipts.mcp_operations,
    })
}

/// The runtime's `run_preparation` slot.
pub struct RuntimeRunPreparation;
impl RunPreparationOwner for RuntimeRunPreparation {
    fn prepare_projects(&self, _ctx: &ProjectsContext, _workspace_id: Option<&str>) -> ProjectsResult<()> {
        prepared(runtime().as_deref())
    }
}
/// Ready while a composed runtime holds the journal.
pub(crate) fn prepared(runtime: Option<&NativeRuntime>) -> ProjectsResult<()> {
    runtime.map(|_| ()).ok_or_else(unavailable)
}

#[cfg(test)]
#[path = "agents_owners_lifecycle_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "agents_owners_lifecycle_host_tests.rs"]
mod host_tests;

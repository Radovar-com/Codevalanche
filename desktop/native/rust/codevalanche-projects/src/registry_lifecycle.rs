//! Native Agent/preview owners reserve project deletion until the guard is dropped.
use super::*;
#[derive(Clone, Debug)]
pub struct ProjectLifecycleScope {
    pub workspace_id: String,
    pub metadata_root: PathBuf,
    pub code_roots: Vec<PathBuf>,
    pub conversation_ids: Vec<String>,
}
/// The native owner keeps admission blocked until Drop and revalidates its reservation on every check.
pub trait ProjectQuiescence {
    fn check_current(&self) -> ProjectsResult<()>;
}
pub trait ProjectLifecycleService {
    /// Atomically prove no admitted/nonterminal/degraded/paused/interrupted canonical or legacy work,
    /// reserve against new admission, then stop preview/retained CLI work and release tree watchers.
    /// Unknown, unavailable or unreadable occupancy MUST refuse. Called after safe filesystem preflight.
    /// Registry and Files mutation guards are already held: implementations must use their native
    /// runtime-owner projections and must not recursively open/mutate Projects or invoke durability.
    fn quiesce_project(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn ProjectQuiescence>>;
    /// Called by deletion before it takes the registry and Files locks: end this
    /// project's runs that no process owns any more (interrupted by a restart,
    /// or parked on a usage limit). Nothing would ever finish them, so without
    /// this a project with one such run could never be removed. Best effort:
    /// `quiesce_project` still decides, and a live run still refuses.
    fn settle_stranded_runs(&self, _ctx: &ProjectsContext, _workspace_id: &str, _code_roots: &[PathBuf]) {}
    /// Bug 10 (5 Dec 2026): the person asked for the deletion and already has their answer, so
    /// this project's runs are stopped the way Close project stops them, not waited for. Called
    /// before `quiesce_project`, only for a deletion asked for that way.
    fn stop_project_runs(&self, _ctx: &ProjectsContext, _workspace_id: &str) {}
    /// The project's own data is gone. Its chats' ids were kept in the profile
    /// (`registry::deleted_project_chats`), so what other owners keep of them
    /// can follow: the agent journal's text, the AI tools' session files. The
    /// Files mutation guard is still held: do the work on another thread.
    fn project_deleted(&self, _ctx: &ProjectsContext, _workspace_id: &str) {}
}
/// Standalone compatibility mode only: any populated or unreadable Agent/runtime state requires its real owner.
pub struct NoProjectAgentState;
fn occupied() -> ProjectsError {
    error(409, "project_delete_running", "project_delete_running").with_details(json!({"paths":[]}))
}
fn state_present(path: &Path, budget: &mut usize) -> ProjectsResult<bool> {
    let m = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(occupied()),
    };
    *budget += 1;
    if *budget > 20000 {
        return Err(occupied());
    }
    if m.file_type().is_symlink() {
        return Err(occupied());
    }
    if codevalanche_platform::paths::is_reparse(&m) {
        return Err(occupied());
    }
    if m.is_dir() {
        for e in fs::read_dir(path)? {
            if state_present(&e?.path(), budget)? {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    if !m.is_file() {
        return Err(occupied());
    }
    if m.len() == 0 {
        return Ok(false);
    }
    if m.len() > 32 * 1024 * 1024 {
        return Err(occupied());
    }
    if path.extension().is_some_and(|v| v == "json") {
        let v = disk::read_json(path).map_err(|_| occupied())?;
        let mut seen = false;
        if let Some(o) = v.as_object() {
            for key in ["conversations", "runs", "items", "pausedRuns"] {
                if let Some(values) = o.get(key) {
                    seen = true;
                    if !values.as_array().is_some_and(|a| a.is_empty()) {
                        return Ok(true);
                    }
                }
            }
            if seen {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
fn prove_empty(ctx: &ProjectsContext, scope: &ProjectLifecycleScope) -> ProjectsResult<()> {
    let mut budget = 0;
    if ctx.profile_dir.exists() {
        physical(&ctx.profile_dir).map_err(|_| occupied())?;
        for e in fs::read_dir(&ctx.profile_dir)? {
            let e = e?;
            let name = e.file_name().to_string_lossy().to_lowercase();
            if [
                "agent", "event", "journal", "run", "session", "codex", "claude", "harness",
            ]
            .iter()
            .any(|part| name.contains(part))
                && state_present(&e.path(), &mut budget)?
            {
                return Err(occupied());
            }
        }
    }
    let mut metadata = vec![scope.metadata_root.join(".creator")];
    if scope.metadata_root.exists() {
        for e in fs::read_dir(&scope.metadata_root)? {
            let e = e?;
            if e.file_name()
                .to_string_lossy()
                .starts_with(".creator.deleting-")
            {
                metadata.push(e.path());
            }
        }
    }
    for root in metadata {
        if !root.exists() {
            continue;
        }
        physical(&root).map_err(|_| occupied())?;
        for e in fs::read_dir(root)? {
            let e = e?;
            let name = e.file_name().to_string_lossy().to_lowercase();
            if [
                "agent",
                "run",
                "paused",
                "prompt",
                "preview",
                "conversation",
                "harness",
            ]
            .iter()
            .any(|part| name.contains(part))
                && state_present(&e.path(), &mut budget)?
            {
                return Err(occupied());
            }
        }
    }
    Ok(())
}
struct EmptyGuard {
    ctx: ProjectsContext,
    scope: ProjectLifecycleScope,
}
impl ProjectQuiescence for EmptyGuard {
    fn check_current(&self) -> ProjectsResult<()> {
        prove_empty(&self.ctx, &self.scope).map_err(|_| occupied())
    }
}
impl ProjectLifecycleService for NoProjectAgentState {
    fn quiesce_project(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn ProjectQuiescence>> {
        prove_empty(ctx, scope).map_err(|_| occupied())?;
        Ok(Box::new(EmptyGuard {
            ctx: ctx.clone(),
            scope: scope.clone(),
        }))
    }
}

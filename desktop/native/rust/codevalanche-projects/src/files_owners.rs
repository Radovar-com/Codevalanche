//! The shared Files mutation owner: the whole owner or one project's share.
use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

/// The shared Files mutation owner. [`mutation_lock`] holds it for every
/// project at once; [`project_mutation_lock`] for one project only. The two
/// exclude each other: a whole-owner holder waits for every project holder to
/// leave and the other way around, and two holders of one project exclude each
/// other. Neither is re-entrant.
///
/// DRUM-ZI-28n (Maintainer's log, 28 Nov): one project deletion held the whole owner
/// for 54 s, and every project read (each passes the durability check under
/// this owner) waited behind it: the notifications 11.7 s, the other projects
/// as long. A deletion and a project read now hold only their own project.
#[derive(Default)]
struct Owners {
    whole: bool,
    projects: BTreeMap<String, ProjectUse>,
}

#[derive(Clone, Copy, PartialEq)]
enum ProjectUse {
    Local,
    Git,
}

impl Owners {
    // Worktrees of distinct projects can share Git refs. Keep Git writers
    // mutually exclusive, without stalling metadata in unrelated projects.
    fn allows(&self, project: &str, usage: ProjectUse) -> bool {
        !self.whole
            && !self.projects.contains_key(project)
            && (usage != ProjectUse::Git || !self.projects.values().any(|u| *u == ProjectUse::Git))
    }
}
fn owners() -> &'static (Mutex<Owners>, std::sync::Condvar) {
    static OWNERS: OnceLock<(Mutex<Owners>, std::sync::Condvar)> = OnceLock::new();
    OWNERS.get_or_init(Default::default)
}
fn owned() -> MutexGuard<'static, Owners> {
    owners().0.lock().unwrap_or_else(|e| e.into_inner())
}
/// Held while it lives; see [`Owners`].
pub struct MutationGuard {
    project: Option<String>,
}
impl MutationGuard {
    pub(crate) fn for_drafts(manifest: &serde_json::Value) -> Self {
        Self::for_manifest(manifest, ProjectUse::Local)
    }

    pub(crate) fn for_git_activity(
        ctx: &crate::ProjectsContext,
        manifest: &serde_json::Value,
    ) -> crate::ProjectsResult<Self> {
        let guard = Self::for_manifest(manifest, ProjectUse::Git);
        // A different Git writer may have kept this request waiting while
        // the project moved. Recheck the registered root before acting.
        ctx.metadata_root(manifest)?;
        Ok(guard)
    }

    fn for_manifest(manifest: &serde_json::Value, usage: ProjectUse) -> Self {
        match manifest["id"]
            .as_str()
            .filter(|id| crate::context::valid_workspace_id(id))
        {
            Some(id) => lock_project(id, usage),
            None => mutation_lock(),
        }
    }
}
impl Drop for MutationGuard {
    fn drop(&mut self) {
        let mut state = owned();
        match self.project.take() {
            Some(project) => {
                state.projects.remove(&project);
            }
            None => state.whole = false,
        }
        drop(state);
        owners().1.notify_all();
    }
}
/// The whole Files mutation owner, every project at once.
pub fn mutation_lock() -> MutationGuard {
    let mut state = owned();
    while state.whole || !state.projects.is_empty() {
        state = owners().1.wait(state).unwrap_or_else(|e| e.into_inner());
    }
    state.whole = true;
    MutationGuard { project: None }
}
/// The Files mutation owner for one project (its registered id) only.
pub fn project_mutation_lock(project: &str) -> MutationGuard {
    lock_project(project, ProjectUse::Local)
}

fn lock_project(project: &str, usage: ProjectUse) -> MutationGuard {
    let mut state = owned();
    // Claim both in one step so no waiter holds a project while waiting on Git.
    while !state.allows(project, usage) {
        state = owners().1.wait(state).unwrap_or_else(|e| e.into_inner());
    }
    state.projects.insert(project.to_owned(), usage);
    MutationGuard {
        project: Some(project.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ProjectUse::{Git, Local};

    #[test]
    fn git_activity_and_local_metadata_keep_their_exclusion_boundaries() {
        let mut state = Owners::default();
        state.projects.insert("a".into(), Git);
        assert!(!state.allows("a", Local));
        assert!(!state.allows("a", Git));
        assert!(!state.allows("b", Git));
        assert!(state.allows("b", Local));
        state.projects.insert("a".into(), Local);
        assert!(!state.allows("a", Git));
        assert!(!state.allows("a", Local));
        assert!(state.allows("b", Git));
        state.projects.clear();
        state.whole = true;
        assert!(!state.allows("b", Git));
        assert!(!state.allows("b", Local));
    }
}

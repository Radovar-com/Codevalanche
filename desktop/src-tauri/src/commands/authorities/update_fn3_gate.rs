//! Shared native workspace admission/deletion gate. The FN4 owner additionally
//! supplies conversation exclusion; this gate makes no cross-Node-lock claim.
use super::*;
use std::sync::{Condvar, OnceLock};
/// One folder's holders. Several projects may share a folder; a reader that
/// names its project is counted under that project, so deleting another
/// project on the same folder is not refused by it.
#[derive(Default)]
struct GateSlot {
    readers: usize,
    writer: bool,
    // Readers that named their project, by project (workspace) id. Readers
    // that named none are counted only in `readers` and block every project.
    by_project: BTreeMap<String, usize>,
}
#[derive(Default)]
pub struct NativeWorkspaceGate {
    state: Mutex<BTreeMap<PathBuf, GateSlot>>,
    changed: Condvar,
}
pub struct WorkspaceGateGuard {
    gate: Arc<NativeWorkspaceGate>,
    root: PathBuf,
    exclusive: bool,
    project: Option<String>,
}
impl Drop for WorkspaceGateGuard {
    fn drop(&mut self) {
        let mut state = self.gate.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = state.get_mut(&self.root) {
            if self.exclusive {
                slot.writer = false
            } else {
                slot.readers -= 1;
                if let Some(project) = &self.project {
                    if let Some(count) = slot.by_project.get_mut(project) {
                        *count -= 1;
                        if *count == 0 {
                            slot.by_project.remove(project);
                        }
                    }
                }
            }
            if slot.readers == 0 && !slot.writer {
                state.remove(&self.root);
            }
        }
        self.gate.changed.notify_all();
    }
}
impl NativeWorkspaceGate {
    pub fn shared() -> Arc<Self> {
        static GATE: OnceLock<Arc<NativeWorkspaceGate>> = OnceLock::new();
        GATE.get_or_init(|| Arc::new(Self::default())).clone()
    }
    pub fn admission(self: &Arc<Self>, root: &std::path::Path) -> AgentResult<WorkspaceGateGuard> {
        self.admit(root, None)
    }
    /// Admission held for one project's work on this folder.
    pub fn admission_for(
        self: &Arc<Self>,
        root: &std::path::Path,
        workspace_id: &str,
    ) -> AgentResult<WorkspaceGateGuard> {
        self.admit(root, (!workspace_id.is_empty()).then(|| workspace_id.to_string()))
    }
    fn admit(
        self: &Arc<Self>,
        root: &std::path::Path,
        project: Option<String>,
    ) -> AgentResult<WorkspaceGateGuard> {
        let root = dunce::canonicalize(root)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| unavailable("fn3_workspace_gate_unavailable"))?;
        while state.get(&root).is_some_and(|slot| slot.writer) {
            state = self
                .changed
                .wait(state)
                .map_err(|_| unavailable("fn3_workspace_gate_unavailable"))?;
        }
        let slot = state.entry(root.clone()).or_default();
        slot.readers += 1;
        if let Some(project) = &project {
            *slot.by_project.entry(project.clone()).or_default() += 1;
        }
        Ok(WorkspaceGateGuard {
            gate: self.clone(),
            root,
            exclusive: false,
            project,
        })
    }
    pub fn exclusive(self: &Arc<Self>, root: &std::path::Path) -> AgentResult<WorkspaceGateGuard> {
        self.close(root, None)
    }
    /// Closes the folder for deleting one project. Only that project's own
    /// readers, or readers that named no project, refuse it: another
    /// project's run on the same folder does not.
    pub fn exclusive_for_project(
        self: &Arc<Self>,
        root: &std::path::Path,
        workspace_id: &str,
    ) -> AgentResult<WorkspaceGateGuard> {
        self.close(root, Some(workspace_id))
    }
    fn close(
        self: &Arc<Self>,
        root: &std::path::Path,
        project: Option<&str>,
    ) -> AgentResult<WorkspaceGateGuard> {
        let root = dunce::canonicalize(root)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| unavailable("fn3_workspace_gate_unavailable"))?;
        // Project deletion already holds registry/files locks; never wait here
        // for an admission that may need one of those locks to finish.
        if state.get(&root).is_some_and(|slot| {
            let named: usize = slot.by_project.values().sum();
            let blocking = match project {
                None => slot.readers,
                Some(id) => {
                    (slot.readers - named) + slot.by_project.get(id).copied().unwrap_or(0)
                }
            };
            blocking > 0 || slot.writer
        }) {
            return Err(unavailable("project_delete_running"));
        }
        state.entry(root.clone()).or_default().writer = true;
        Ok(WorkspaceGateGuard {
            gate: self.clone(),
            root,
            exclusive: true,
            project: None,
        })
    }
}
#[cfg(test)]
mod shared_folder_tests {
    use super::*;
    #[test]
    fn another_projects_run_on_the_same_folder_does_not_refuse_deleting_this_project() {
        let dir = tempfile::tempdir().unwrap();
        let gate = Arc::new(NativeWorkspaceGate::default());
        // Project "other" has a run admitted on the folder "Mobile" also uses.
        let run = gate.admission_for(dir.path(), "other").unwrap();
        // Deleting "mobile" is not refused by it.
        drop(gate.exclusive_for_project(dir.path(), "mobile").unwrap());
        // Deleting "other" still is: its own run is on the folder.
        assert!(gate.exclusive_for_project(dir.path(), "other").is_err());
        drop(run);
        // A reader that named no project still refuses every deletion.
        let unnamed = gate.admission(dir.path()).unwrap();
        assert!(gate.exclusive_for_project(dir.path(), "mobile").is_err());
        drop(unnamed);
        drop(gate.exclusive_for_project(dir.path(), "other").unwrap());
    }
}

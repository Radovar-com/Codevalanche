//! Bug 12 (H → J, 5 Dec 2026): a deleted project kept its mission `active`, so every start
//! ticked it again (47 rows on Maintainer's PC, deleted projects among them).

use super::*;

impl Missions {
    /// The project was deleted: its mission is archived, so no tick touches it again. Its runs
    /// were stopped by the deletion; its rows stay, as for any archived mission. `true` when a
    /// mission was open.
    pub fn retire_deleted_project(&self, workspace_id: &str) -> MissionsResult<bool> {
        Ok(self.retire_deleted(&|project| project.workspace_id == workspace_id)? > 0)
    }

    /// Once per start: every open mission whose project `gone` says was deleted (or removed)
    /// is archived. Answers how many.
    pub fn retire_deleted(&self, gone: &dyn Fn(&Project) -> bool) -> MissionsResult<usize> {
        let mut retired = 0;
        for project in self.store.projects()? {
            let _guard = self.serial(&project.workspace_id);
            let Some(project) = self.store.project(&project.workspace_id)? else { continue };
            if project.lifecycle == Lifecycle::Archived || !gone(&project) {
                continue;
            }
            // A lifecycle this build cannot read (a newer app's) is left as it is.
            let archived = self.store.update_project(&project.workspace_id, |p| {
                p.lifecycle = Lifecycle::Archived;
                Ok(())
            });
            retired += usize::from(archived.is_ok());
        }
        Ok(retired)
    }
}

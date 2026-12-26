//! Tasks whose definition is gone from their project are retired.
use super::*;

impl AutomationDomain {
    pub(super) fn retire_missing(&self, w: &Workspace, g: &WorkspaceGuard, now: i64) -> Result<()> {
        let definitions = g.definitions()?;
        let digest = workspace_digest(&w.root);
        if self.owners()?.unreadable.contains(&digest) {
            return Ok(());
        }
        for record in self.delivery.read()?.authorities.values() {
            let p = &record.projection;
            let elsewhere = self
                .owners()?
                .by_automation
                .get(&p.automation_id)
                .is_some_and(|owner| owner != &w.id);
            if p.workspace_root_digest == digest
                && !definitions.iter().any(|a| a.id == p.automation_id)
                && !elsewhere
            {
                if self
                    .delivery
                    .read()?
                    .leases()
                    .any(|l| l.authority_id == p.authority_id)
                {
                    continue;
                }
                self.mutate(|a| a.retire_authority(&p.authority_id, &p.fingerprint, now))?;
            }
        }
        Ok(())
    }
}

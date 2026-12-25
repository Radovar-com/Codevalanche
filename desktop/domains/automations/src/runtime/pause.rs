//! F04: what a project's pause means for its scheduled tasks. Nothing is
//! claimed meanwhile, so the one delivery every project shares stays free and
//! the missed slots are one run once the pause ends.
use super::*;

impl AutomationDomain {
    /// 1.1.70.4 Astra #4: a scheduled run still waiting to be admitted does
    /// not start once its automation was turned off (a manual run of a
    /// disabled automation still does). Nor once its project was put on
    /// pause: waiting for the pause to end would hold every other project's
    /// tasks. The pause also holds the automatic retry of a run that failed.
    pub(super) fn no_longer_wanted(&self, w: &Workspace, g: &WorkspaceGuard, lease: &DeliveryLeaseV1, row: &Value) -> Result<bool> {
        let by_itself = !matches!(lease.identity, DeliveryIdentityV1::Manual { .. });
        Ok((by_itself && self.agent.routines_held(w))
            || (matches!(lease.identity, DeliveryIdentityV1::Schedule { .. })
                && g.definitions()?.iter().any(|a| row["automationId"] == a.id.as_str() && !a.enabled)))
    }

    /// The definitions this pass goes through: none of a paused project's, neither its
    /// own tasks nor the owner's automations. Their "run now" does not pass here.
    pub(super) fn without_held(&self, w: &Workspace, mut definitions: Vec<Automation>) -> Vec<Automation> {
        if !definitions.is_empty() && self.agent.routines_held(w) {
            definitions.clear();
        }
        definitions
    }
}

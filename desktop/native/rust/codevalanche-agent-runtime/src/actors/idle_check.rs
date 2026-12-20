//! Physical revalidation while a retained CLI is silent. No cached permission.
use super::ActorResources;
use crate::{AgentError, AgentResult};
use std::time::{Duration, Instant};

/// Safety-net full disk/environment revalidation cadence while a retained CLI
/// is completely silent. In-memory revocations (`idle_revocation`) still run on
/// every wake, and every command, handoff, or incoming CLI frame forces a full
/// `assert_current()` check immediately.
const REFRESH: Duration = Duration::from_millis(2_500);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CheckSource {
    Authority,
    Model,
    RetainedModel,
}

#[derive(Default)]
pub(super) struct IdleCheck {
    since: Option<Instant>,
    timed_out: bool,
}

impl IdleCheck {
    pub fn timeout(&mut self) {
        self.timed_out = true;
    }

    pub fn check_all(
        &mut self,
        resources: &ActorResources,
        retained: &[ActorResources],
        quiet: bool,
    ) -> Result<(), (CheckSource, AgentError)> {
        let silent = std::mem::take(&mut self.timed_out) && quiet;
        let use_idle = silent && self.since.is_some_and(|start| start.elapsed() < REFRESH);
        if use_idle {
            let auth = resources
                .authority
                .idle_revocation()
                .unwrap_or_else(|| resources.authority.assert_current());
            auth.map_err(|e| (CheckSource::Authority, e))?;

            let model = resources
                .model
                .idle_revocation()
                .unwrap_or_else(|| resources.model.assert_current());
            model.map_err(|e| (CheckSource::Model, e))?;

            for old in retained
                .iter()
                .filter(|old| old.model.managed_run().is_some_and(|run| run.lease().is_some()))
            {
                let old_check = old
                    .model
                    .idle_revocation()
                    .unwrap_or_else(|| old.model.assert_current());
                old_check.map_err(|e| (CheckSource::RetainedModel, e))?;
            }
            return Ok(());
        }

        self.since = quiet.then(Instant::now);
        Self::full_check(resources, retained)
    }

    /// Recheck EACH command, handoff, or incoming frame with full physical validation.
    pub fn wake_all(
        &mut self,
        resources: &ActorResources,
        retained: &[ActorResources],
    ) -> AgentResult<()> {
        self.since = None;
        self.timed_out = false;
        Self::full_check(resources, retained).map_err(|(_, e)| e)
    }

    fn full_check(
        resources: &ActorResources,
        retained: &[ActorResources],
    ) -> Result<(), (CheckSource, AgentError)> {
        resources
            .authority
            .assert_current()
            .map_err(|e| (CheckSource::Authority, e))?;
        resources
            .model
            .assert_current()
            .map_err(|e| (CheckSource::Model, e))?;
        for old in retained
            .iter()
            .filter(|old| old.model.managed_run().is_some_and(|run| run.lease().is_some()))
        {
            old.model
                .assert_current()
                .map_err(|e| (CheckSource::RetainedModel, e))?;
        }
        Ok(())
    }
}

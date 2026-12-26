//! Physical revalidation of a CLI's access, while it is silent and while its
//! turn is open. No cached permission: every wake still asks the live, in-memory
//! revocations, and whatever is asked of the CLI or by it has a full check.
use super::{controls::{ControlEnvelope, ControlReply}, ActorResources};
use crate::{AgentError, AgentResult};
use std::time::{Duration, Instant};

/// Safety-net full disk/environment revalidation cadence while a retained CLI
/// is completely silent. In-memory revocations (`idle_revocation`) still run on
/// every wake, and every command, handoff, or incoming CLI frame forces a full
/// `assert_current()` check immediately.
const REFRESH: Duration = Duration::from_millis(2_500);

/// The oldest a full check may be while a turn is open. The actor wakes for every
/// piece of the answer and every 10 ms in between, and a full check reads the
/// project, its deletions and the account from disk: about 21,000 file operations
/// a second for one streamed answer (1.1.90, 22 Dec 2026). A change made on disk
/// must be seen within 250 ms, the wake that finds it included.
const OPEN_TURN_REFRESH: Duration = Duration::from_millis(150);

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
    /// When the last full check of the open turn began. `None`: the next wake makes one.
    open_since: Option<Instant>,
}

impl IdleCheck {
    pub fn timeout(&mut self) {
        self.timed_out = true;
    }

    /// One wake of a parked CLI. `quiet`: it owes nothing and nobody waits for it.
    pub fn check_all(
        &mut self,
        resources: &ActorResources,
        retained: &[ActorResources],
        quiet: bool,
    ) -> Result<(), (CheckSource, AgentError)> {
        self.open_since = None;
        let silent = std::mem::take(&mut self.timed_out) && quiet;
        if silent && self.since.is_some_and(|start| start.elapsed() < REFRESH) {
            return Self::revocations(resources, retained);
        }

        self.since = quiet.then(Instant::now);
        Self::full_check(resources, retained)
    }

    /// One wake of an open turn: the full check when the last one is old enough,
    /// the in-memory revocations otherwise.
    pub fn check_open_turn(
        &mut self,
        resources: &ActorResources,
        retained: &[ActorResources],
    ) -> Result<(), (CheckSource, AgentError)> {
        self.since = None;
        if self.open_since.is_some_and(|start| start.elapsed() < OPEN_TURN_REFRESH) {
            return Self::revocations(resources, retained);
        }
        // Counted from before the reads: what they saw may have changed since.
        // Only a check that passed counts: after a refusal every wake reads again.
        let began = Instant::now();
        self.open_since = None;
        Self::full_check(resources, retained)?;
        self.open_since = Some(began);
        Ok(())
    }

    /// Recheck EACH command, handoff, request of the CLI, or frame of a parked CLI
    /// with full physical validation. What follows may replace the resources, so
    /// the next wake makes a full check too.
    pub fn check_now(
        &mut self,
        resources: &ActorResources,
        retained: &[ActorResources],
    ) -> Result<(), (CheckSource, AgentError)> {
        *self = Self::default();
        Self::full_check(resources, retained)
    }

    /// [`Self::check_now`] for a caller that does not tell the sources apart.
    pub fn wake_all(
        &mut self,
        resources: &ActorResources,
        retained: &[ActorResources],
    ) -> AgentResult<()> {
        self.check_now(resources, retained).map_err(|(_, e)| e)
    }

    /// [`Self::check_open_turn`] for an actor that holds no other run's resources:
    /// the code its run fails with.
    pub fn open_turn(&mut self, resources: &ActorResources) -> Result<(), String> {
        self.check_open_turn(resources, &[]).map_err(|(_, e)| e.code)
    }

    /// The full check of such an actor, made now: before the CLI is sent anything
    /// and before what it asks for is answered or shown to the person.
    pub fn now(&mut self, resources: &ActorResources) -> Result<(), String> {
        self.wake_all(resources, &[]).map_err(|e| e.code)
    }

    /// The same before a command of the person is carried out. A refused one gets
    /// the answer of every command still waiting when an actor closes.
    pub fn command(&mut self, resources: &ActorResources, command: &ControlEnvelope) -> Result<(), String> {
        self.now(resources).inspect_err(|_| {
            let _ = command.reply.try_send(ControlReply::Refused("actor_closed".into()));
        })
    }

    fn revocations(
        resources: &ActorResources,
        retained: &[ActorResources],
    ) -> Result<(), (CheckSource, AgentError)> {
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
        Ok(())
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

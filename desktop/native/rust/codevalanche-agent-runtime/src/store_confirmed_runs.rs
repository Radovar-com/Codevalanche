//! Wake readers only after the writer's durable ACK has been folded into the index.
use super::{nonce, unknown, unsigned_mutation, Index, RuntimeStore};
use crate::{AgentError, AgentResult};
use codevalanche_projects::{ProjectsContext, WorkspaceAuthorization};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

const MAX_AUDIENCES: usize = 64;

#[derive(Default)]
pub(super) struct ConfirmedRunsWake {
    changed: Condvar,
    generation: OnceLock<String>,
    capture: AtomicU64,
    audiences: Mutex<Vec<AudienceVersion>>,
}

struct AudienceVersion {
    tenant: String,
    owner: String,
    profile: PathBuf,
    storage: PathBuf,
    home: PathBuf,
    authority: Option<Arc<dyn WorkspaceAuthorization>>,
    version: ViewVersion,
}

impl AudienceVersion {
    fn matches(&self, context: &ProjectsContext) -> bool {
        self.tenant == context.tenant_id
            && self.owner == context.owner_id
            && self.profile == context.profile_dir
            && self.storage == context.storage_root
            && self.home == context.home_dir
            && match (&self.authority, &context.authorization) {
                (Some(left), Some(right)) => Arc::ptr_eq(left, right),
                (None, None) => true,
                _ => false,
            }
    }
}

#[derive(Default)]
struct ViewVersion {
    capture: u64,
    seq: u64,
    validator: String,
}

impl ViewVersion {
    fn accept(&mut self, capture: u64, validator: &str) -> AgentResult<Option<u64>> {
        if capture < self.capture {
            return Ok(None);
        }
        if self.validator != validator {
            self.seq = self
                .seq
                .checked_add(1)
                .filter(|seq| *seq <= 9_007_199_254_740_991)
                .ok_or_else(unknown)?;
            self.validator.clear();
            self.validator.push_str(validator);
        }
        self.capture = capture;
        Ok(Some(self.seq))
    }
}

impl ConfirmedRunsWake {
    pub(super) fn published(&self) {
        if self.generation.get().is_some() {
            self.changed.notify_all();
        }
    }
}

impl RuntimeStore {
    /// Indexed committed sequence only; unavailable history is never an empty head.
    pub fn head_sequence(&self, id: &str) -> AgentResult<u64> {
        let index = self.lock()?;
        let Some(position) = index.positions.get(id) else {
            return Ok(0);
        };
        Ok(index.runs[*position].1.event_count as u64)
    }

    /// A synchronization key from the verified projection. This carries no
    /// permission to read or change the run and needs no history hydration.
    pub(crate) fn indexed_transition_scope(
        &self,
        id: &str,
    ) -> AgentResult<Option<(String, String)>> {
        let index = self.lock()?;
        Ok(index.positions.get(id).map(|position| {
            let workspace = &index.runs[*position].1.projection.logic_view()["workspace"];
            match workspace["id"].as_str().filter(|id| !id.is_empty()) {
                Some(workspace_id) => (
                    workspace_id.into(),
                    workspace["conversationId"].as_str().unwrap_or("").into(),
                ),
                None => (String::new(), id.into()),
            }
        }))
    }

    pub(crate) fn running_work_generation(&self) -> &str {
        self.confirmed_runs.generation.get_or_init(nonce)
    }

    /// Validate an issued sequence in the caller's existing observation audience.
    pub(crate) fn has_running_work_cursor(
        &self,
        context: &ProjectsContext,
        generation: &str,
        seq: u64,
    ) -> AgentResult<bool> {
        if seq == 0 || self.confirmed_runs.generation.get().map(String::as_str) != Some(generation) {
            return Ok(false);
        }
        let audiences = self.confirmed_runs.audiences.lock().map_err(|_| unknown())?;
        Ok(audiences
            .iter()
            .any(|audience| audience.matches(context) && seq <= audience.version.seq))
    }

    pub(crate) fn running_work_capture(&self) -> AgentResult<u64> {
        self.confirmed_runs
            .capture
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |capture| {
                capture.checked_add(1)
            })
            .map_err(|_| unknown())
    }

    pub(crate) fn publish_running_work_view(
        &self,
        context: &ProjectsContext,
        frontier: &str,
        capture: u64,
        validator: &str,
    ) -> AgentResult<Option<u64>> {
        // The writer never takes the audience lock. Keep the existing index
        // guard only for the final frontier check and the sequence assignment.
        let mut audiences = self
            .confirmed_runs
            .audiences
            .lock()
            .map_err(|_| unknown())?;
        let index = self.lock()?;
        if self.running_work_frontier_locked(&index)? != frontier {
            return Ok(None);
        }
        if let Some(audience) = audiences
            .iter_mut()
            .find(|audience| audience.matches(context))
        {
            return audience.version.accept(capture, validator);
        }
        if audiences.len() >= MAX_AUDIENCES {
            return Err(unknown());
        }
        let mut version = ViewVersion::default();
        let sequence = version.accept(capture, validator)?;
        audiences.push(AudienceVersion {
            tenant: context.tenant_id.clone(),
            owner: context.owner_id.clone(),
            profile: context.profile_dir.clone(),
            storage: context.storage_root.clone(),
            home: context.home_dir.clone(),
            authority: context.authorization.clone(),
            version,
        });
        Ok(sequence)
    }

    // The global signed head stays inside the native store. It is only a wake
    // predicate, never a cursor sent to an authorized view.
    pub(crate) fn running_work_frontier(&self) -> AgentResult<String> {
        let index = self.lock()?;
        self.running_work_frontier_locked(&index)
    }

    fn running_work_frontier_locked(&self, index: &Index) -> AgentResult<String> {
        if index.closing {
            return Err(unknown());
        }
        if let Some(error) = &index.unavailable {
            return Err(error.clone());
        }
        self.writer
            .as_ref()
            .ok_or_else(unsigned_mutation)?
            .last_committed_head()
            .map_err(AgentError::from)?
            .document()["mac"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(unknown)
    }

    pub(crate) fn wait_for_running_work(
        &self,
        frontier: &str,
        timeout: Duration,
    ) -> AgentResult<bool> {
        let started = Instant::now();
        let mut index = self.lock()?;
        loop {
            if self.running_work_frontier_locked(&index)? != frontier {
                return Ok(true);
            }
            let remaining = timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Ok(false);
            }
            index = self
                .confirmed_runs
                .changed
                .wait_timeout(index, remaining)
                .map_err(|_| unknown())?
                .0;
        }
    }

    pub(crate) fn heads_of_confirmed_runs(&self, ids: &[&str]) -> AgentResult<Vec<u64>> {
        let index = self.lock()?;
        Ok(ids
            .iter()
            .map(|id| {
                index
                    .positions
                    .get(*id)
                    .map_or(0, |position| index.runs[*position].1.event_count as u64)
            })
            .collect())
    }
}

#[cfg(test)]
#[test]
fn delayed_capture_cannot_resequence_a_newer_view() {
    let mut view = ViewVersion::default();
    assert_eq!(view.accept(1, "a").unwrap(), Some(1));
    assert_eq!(view.accept(4, "a-and-b").unwrap(), Some(2));
    assert_eq!(view.accept(3, "a").unwrap(), None);
    assert_eq!(view.accept(5, "a-and-b").unwrap(), Some(2));
    assert_eq!(view.accept(6, "a").unwrap(), Some(3));
}

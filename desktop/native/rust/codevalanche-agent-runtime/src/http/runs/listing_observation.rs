//! Read-only observation of the same running-work view the GET route serves.
use super::{history, not_authorized, RunningWorkRead, RunsService};
use crate::{
    projection::array, projection_legacy_strings::ShadowStrings, store::confirmed_runs::RunningWorkSeen,
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

pub struct RunningWorkFrame {
    pub generation: String,
    pub seq: u64,
    /// An internal equality validator. Wire sequence assignment belongs to the stream owner.
    pub validator: String,
    pub running: Value,
    shadows: Option<Arc<ShadowStrings>>,
}

impl RunningWorkFrame {
    /// Preserve the same legacy UTF-16 wire encoding as GET.
    pub fn running_json(&self) -> String {
        super::stringify_running(&self.running, self.shadows.as_deref())
    }
}

/// How often the list is read again while its runs only write. A read goes
/// through every running run from its start, and an answer commits a piece about
/// ten times a second.
const OUTPUT_REFRESH: Duration = Duration::from_secs(1);

pub struct RunningWorkObservation {
    service: Arc<RunsService>,
    context: AgentContext,
    seen: RunningWorkSeen,
    validator: String,
    check_liveness_at: Option<Instant>,
}

impl RunsService {
    /// The caller resolves the desktop feature switch and owns live session
    /// revocation immediately before delivery. Disabled does not acquire state.
    pub fn open_running_work_observation(
        self: &Arc<Self>,
        context: AgentContext,
        enabled: bool,
    ) -> AgentResult<Option<(RunningWorkFrame, RunningWorkObservation)>> {
        if !enabled {
            return Ok(None);
        }
        let (seen, frame) = self.running_work_frame(&context)?;
        let observation = RunningWorkObservation {
            service: self.clone(),
            context,
            seen,
            validator: frame.validator.clone(),
            check_liveness_at: liveness_deadline(&frame.running),
        };
        Ok(Some((frame, observation)))
    }

    fn running_work_frame(
        &self,
        context: &AgentContext,
    ) -> AgentResult<(RunningWorkSeen, RunningWorkFrame)> {
        let store = &self.runtime.store;
        // A complete read can do Projects/lease I/O. Only accept it when
        // bracketed by the same durable frontier; never hold the index over it.
        for _ in 0..3 {
            let capture = store.running_work_capture()?;
            let before = store.running_work_seen()?;
            let mut view = self.read_running_work(context, true)?;
            // GET's diagnostic "scanned" is a pre-authorization count.
            if let Some(payload) = view.payload.as_object_mut() {
                payload.shift_remove("scanned");
            }
            let revisions = self.authorized_running_heads(context)?;
            // Projects can change while the list is being assembled even if
            // no journal append occurs. A row refused by the later authority
            // check cannot leave this capture.
            if array(&view.payload["runs"]).iter().any(|row| {
                !row["runId"].as_str().is_some_and(|id| {
                    revisions
                        .binary_search_by(|(allowed, _)| allowed.as_str().cmp(id))
                        .is_ok()
                })
            }) {
                continue;
            }
            let generation = store.running_work_generation().to_owned();
            let validator = history::sha256_hex(
                &json!([
                    generation,
                    context.projects.tenant_id,
                    context.projects.owner_id,
                    revisions,
                    view.etag()
                ])
                .to_string(),
            );
            let Some(seq) =
                store.publish_running_work_view(&context.projects, &before, capture, &validator)?
            else {
                continue;
            };
            let RunningWorkRead { payload, shadows } = view;
            return Ok((
                before,
                RunningWorkFrame {
                    generation,
                    seq,
                    validator,
                    running: payload,
                    shadows,
                },
            ));
        }
        Err(AgentError::new(
            503,
            "runtime_truth_unknown",
            "runtime_truth_unknown",
        ))
    }

    // Include confirmed terminal heads in the validator, never in the payload.
    // A run that both starts and ends between two reads must still move it.
    fn authorized_running_heads(&self, context: &AgentContext) -> AgentResult<Vec<(String, u64)>> {
        let store = &self.runtime.store;
        let starts = store.first_events_for_wire()?;
        let asked: Vec<_> = starts
            .iter()
            .filter_map(|(id, start)| {
                (start.value["kind"] == "run.started" && matches_session(context, &start.value))
                    .then_some((id.as_str(), start))
            })
            .collect();
        let mut allowed = Vec::new();
        let mut ended = None;
        for ((id, _), answer) in asked
            .iter()
            .zip(self.runtime.authorize_run_starts(context, &asked))
        {
            match answer {
                Ok(()) => allowed.push(*id),
                Err(error) if not_authorized(&error) => (),
                // A disconnected or replaced folder cannot authorize a row.
                // Its terminal runs contribute no live work. Never suppress
                // uncertainty about a potentially running turn or the store.
                Err(error) if error.status == 409
                    && matches!(error.code.as_str(), "folder_unavailable" | "folder_replaced") =>
                {
                    if ended.is_none() {
                        ended = Some(store.ended_run_ids()?);
                    }
                    if !ended.as_ref().is_some_and(|ids| ids.contains(*id)) {
                        return Err(error);
                    }
                }
                Err(error) => return Err(error),
            }
        }
        let heads = store.heads_of_confirmed_runs(&allowed)?;
        let mut versions: Vec<_> = allowed
            .into_iter()
            .zip(heads)
            .filter(|(_, sequence)| *sequence > 0)
            .map(|(id, sequence)| (id.to_owned(), sequence))
            .collect();
        versions.sort_unstable();
        Ok(versions)
    }
}

impl RunningWorkObservation {
    /// Intermediate commits can coalesce, and output does for `OUTPUT_REFRESH`. A
    /// slow reader receives the latest verified replacement, without holding a
    /// queue or slowing the writer.
    pub fn wait_change(&mut self, timeout: Duration) -> AgentResult<Option<RunningWorkFrame>> {
        let started = Instant::now();
        loop {
            let remaining = timeout.saturating_sub(started.elapsed());
            let wait = self.check_liveness_at.map_or(remaining, |deadline| {
                remaining.min(deadline.saturating_duration_since(Instant::now()))
            });
            let changed = self
                .service
                .runtime
                .store
                .wait_for_running_work(&self.seen, OUTPUT_REFRESH, wait)?;
            if !changed
                && !self
                    .check_liveness_at
                    .is_some_and(|deadline| deadline <= Instant::now())
            {
                return Ok(None);
            }
            let (seen, frame) = self.service.running_work_frame(&self.context)?;
            self.seen = seen;
            self.check_liveness_at = liveness_deadline(&frame.running);
            if frame.validator != self.validator {
                self.validator.clone_from(&frame.validator);
                return Ok(Some(frame));
            }
            if started.elapsed() >= timeout {
                return Ok(None);
            }
        }
    }
}

pub(super) fn matches_session(context: &AgentContext, start: &Value) -> bool {
    let binding = &start["payload"]["nativeRunBinding"];
    // Older runs without a binding still use the existing Projects check.
    !binding["tenantId"]
        .as_str()
        .is_some_and(|tenant| tenant != context.projects.tenant_id)
        && !binding["userId"]
            .as_str()
            .is_some_and(|owner| owner != context.projects.owner_id)
}

fn liveness_deadline(running: &Value) -> Option<Instant> {
    let stale_after = running["staleAfterMs"].as_u64()?;
    let due_in = array(&running["runs"])
        .iter()
        .filter_map(|item| {
            if item["liveness"] != "live" || item["rescuedByWorkerLease"] == true {
                return None;
            }
            let age = item["lastEventAgeMs"].as_u64()?;
            stale_after.checked_sub(age)?.checked_add(1)
        })
        .min()?;
    Instant::now().checked_add(Duration::from_millis(due_in))
}

//! Group commit (1.1.85.3 J): consecutive streamed events of one run share one
//! durable commit. Under host disk load one fsync took 0.4-0.7 s on Linux and a
//! streamed answer was committed one piece at a time (about 9 fsyncs each), so a
//! 27 s answer took about 18 minutes to reach the window.
//!
//! Only the kinds that never change what a run may do next are grouped, and only
//! on a run that already exists: `tool.stdout`, `tool.stderr`, `evidence.added`.
//! Every event gets exactly the checks `append` gives it, against the state the
//! events before it in the group leave, and is folded only after the shared
//! durable acknowledgment, in order. Anything else takes `append`, one by one.
use super::*;
use codevalanche_agent_durable_writer::ManyAdmission;

/// Kinds a group may carry: none of them ends, cancels or re-scopes a run.
pub(crate) fn groupable(kind: &str) -> bool {
    matches!(kind, "tool.stdout" | "tool.stderr" | "evidence.added")
}
/// Most events one group takes (the writer's admission budget is 256).
pub(crate) const MAX_GROUP: usize = 64;

impl RuntimeStore {
    /// Durable append commits the journal writer made since it opened; a group
    /// commit counts once. Diagnostics and tests.
    pub fn durable_commits(&self) -> u64 {
        self.writer.as_ref().map(|writer| writer.durable_commits()).unwrap_or(0)
    }
    /// Commits `items` of run `id` in order. The answer holds the committed
    /// (masked) events, in order, for every event committed before the first
    /// failure, and that failure if there was one. No event is folded or
    /// published before its durable acknowledgment.
    pub fn append_many(
        &self,
        id: &str,
        items: &[(String, Value)],
        at: &str,
    ) -> (Vec<Value>, Option<AgentError>) {
        let one_by_one = |items: &[(String, Value)]| {
            let mut committed = Vec::with_capacity(items.len());
            for (kind, payload) in items {
                match self.append(id, kind, payload, at) {
                    Ok(event) => committed.push(event),
                    Err(error) => return (committed, Some(error)),
                }
            }
            (committed, None)
        };
        if items.len() < 2 || items.len() > MAX_GROUP || !items.iter().all(|(kind, _)| groupable(kind)) {
            return one_by_one(items);
        }
        match self.commit_group(id, items, at) {
            Some(answer) => answer,
            None => one_by_one(items),
        }
    }
    /// `None`: nothing was submitted, and the one-by-one path answers instead.
    fn commit_group(
        &self,
        id: &str,
        items: &[(String, Value)],
        at: &str,
    ) -> Option<(Vec<Value>, Option<AgentError>)> {
        let writer = self.writer.as_ref()?;
        let shadows = self.legacy.shadows().ok()?;
        if !valid_id(id)
            || items.iter().any(|(_, payload)| {
                crate::projection_legacy_strings::contains_shadows(payload, shadows.as_ref())
            })
        {
            return None;
        }
        let mut index = self.lock().ok()?;
        self.require_verified().ok()?;
        let position = *index.positions.get(id)?;
        let run = &index.runs[position].1;
        if run.control || run.policy_opaque || kernel::assert_mutation_allowed(run.projection.logic_view()).is_err() {
            return None;
        }
        let count = run.event_count;
        let mut validation = run.validation.clone();
        let mut events = Vec::with_capacity(items.len());
        for (n, (kind, payload)) in items.iter().enumerate() {
            let mut event = json!({"v":1,"runId":id,"seq":count+n+1,"ts":at,"kind":kind,"payloadV":1,"payload":payload});
            if kind == "evidence.added"
                && codevalanche_agent_durable_writer::evidence_fit::over_payload_budget(payload)
                && !codevalanche_agent_durable_writer::event_size_fits(&event)
            {
                codevalanche_agent_durable_writer::evidence_fit::fit_evidence_payload(&mut event["payload"]);
            }
            // The same verdicts `append` would give, each against the state the
            // events before it leave. A refusal is answered by `append` itself.
            let verdict = validation.trial(&event);
            if ensure_valid(&verdict, false).is_err() || kernel::validate_projection_event(&event).is_err() {
                return None;
            }
            validation.advance(&event);
            events.push(event);
        }
        let restored = match &run.details {
            Some(_) => Some(run.complete().ok()?.into_owned()),
            None => None,
        };
        let tickets = loop {
            match writer.append_many(events.clone(), at.into()) {
                ManyAdmission::Admitted(tickets) => break tickets,
                ManyAdmission::Backpressure => {
                    writer.wait_ready(Duration::from_millis(20));
                }
                // Nothing was submitted: the one-by-one path gives the usual answer.
                ManyAdmission::Refused(_) => return None,
            }
        };
        // Every ticket is answered only after the shared commit is durable.
        let answers: Vec<_> = tickets.into_iter().map(|ticket| ticket.wait_event()).collect();
        let mut committed_events = Vec::with_capacity(events.len());
        let mut failure = None;
        let mut restored = restored;
        for (event, answer) in events.iter().zip(answers) {
            let committed = match answer {
                Ok(committed) => committed,
                Err(error) => {
                    let refusal = AgentError::from(error.clone());
                    if ![
                        "run_lease_held",
                        "run_lease_expired_requires_takeover",
                        "run_lease_takeover_grant_mismatch",
                        "durable_writer_event_too_large",
                    ]
                    .contains(&error.as_str())
                    {
                        index.unavailable = Some(unknown());
                        self.run_wakes.changed_store();
                    }
                    failure = Some(refusal);
                    break;
                }
            };
            let run = &mut index.runs[position].1;
            if let Some(projection) = restored.take() {
                run.projection = projection;
                run.details = None;
                run.snapshot_part = None;
            }
            run.validation.advance(&committed);
            let applied = ensure_valid(&run.validation.verdict(), false)
                .and_then(|_| kernel::apply_projection(&mut run.projection, &committed));
            if let Err(error) = applied {
                index.unavailable = Some(unknown());
                self.run_wakes.changed_store();
                failure = Some(error);
                break;
            }
            run.events.push(committed.clone());
            run.event_count += 1;
            snapshot::fold_summary(&mut run.summary, &committed);
            index.total_events = index.total_events.saturating_add(1);
            fold_ids(&mut index.ids, &committed);
            if let Ok(mut live) = self.live.lock() {
                live.remember(event, &committed, crate::RuntimeClock::unix_ms(&crate::RealClock));
            }
            committed_events.push(committed);
        }
        let snapshot = if committed_events.is_empty() { None } else { self.maybe_snapshot(&mut index) };
        drop(index);
        if !committed_events.is_empty() {
            self.run_wakes.notify_run(id);
            self.confirmed_runs.published();
        }
        if let Some(snapshot) = snapshot {
            self.finish_state_snapshot(snapshot);
        }
        Some((committed_events, failure))
    }
}

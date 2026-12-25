//! What the active-agents list remembers of a run between two reads: a read
//! takes only the events committed since the last one.
use super::history_running::{ends_run, harness_of, Facts};
use crate::{
    kernel::EventKind, projection::text, projection_legacy_strings::ShadowStrings, AgentError, AgentResult, RuntimeStore,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

pub(crate) struct RunRead {
    /// The events folded so far, and the journal rewrite they were read under.
    count: usize,
    epoch: u64,
    /// The first event, and every later one a row looks at by itself.
    heard: Vec<Value>,
    last: (Value, Value),
    ended: bool,
    facts: Facts,
    /// The run's state without tool output and evidence bodies.
    state: AgentResult<Value>,
    shadows: Arc<ShadowStrings>,
    /// The row made from `count` events, by whether the journal was verified.
    row: Option<(bool, Option<Value>)>,
}

/// Events whose content a row reads directly. All the others only reach it through the state or `Facts`.
fn is_heard(event: &Value) -> bool {
    let kind = text(&event["kind"]);
    matches!(kind, "run.started" | "run.cancel.requested")
        || kind.starts_with("approval.")
        || kind.starts_with("user_question.")
}

impl RunRead {
    fn new(epoch: u64, harness: Option<Value>) -> Self {
        Self {
            count: 0,
            epoch,
            heard: vec![],
            last: (Value::Null, Value::Null),
            ended: false,
            facts: Facts::new(harness),
            state: Ok(Value::Null),
            shadows: Arc::default(),
            row: None,
        }
    }

    /// A run given whole, as the presentation oracles do.
    pub(super) fn whole(events: &[Value]) -> Self {
        let sorted = super::history::by_seq(events);
        let state = crate::kernel::replay(&sorted);
        let harness = state.as_ref().ok().and_then(harness_of);
        let mut run = Self::new(0, harness);
        run.add(&sorted, state);
        run
    }

    fn add(&mut self, events: &[Value], state: AgentResult<Value>) {
        for event in events {
            if self.count == 0 || is_heard(event) {
                self.heard.push(event.clone());
            }
            self.ended |= ends_run(event);
            self.facts.accept(event);
            self.count += 1;
        }
        if let Some(event) = events.last() {
            self.last = (event["seq"].clone(), event["ts"].clone());
        }
        self.state = state;
        self.row = None;
    }

    /// Bring `kept` up to the journal. `None` when the store has no such run.
    fn read(store: &RuntimeStore, id: &str, kept: Option<Self>) -> AgentResult<Option<Self>> {
        // Read before the events: a rewrite in between is seen at the next read.
        let epoch = store.history_epoch();
        let mut kept = kept.filter(|run| run.epoch == epoch);
        loop {
            let from = kept.as_ref().map_or(0, |run| run.count);
            let Some(added) = store.read_run_added(id, from)? else {
                return Ok(None);
            };
            let Some(state) = added.state else {
                return Ok(kept);
            };
            let harness = harness_of(&state);
            let mut run = match kept.take() {
                Some(run) if added.from == from && run.facts.reads_as(&harness) => run,
                Some(_) if added.from != 0 => continue,
                _ => Self::new(epoch, harness),
            };
            run.add(&added.events, Ok(state));
            run.shadows = added.shadows;
            return Ok(Some(run));
        }
    }

    pub(super) fn ended(&self) -> bool {
        self.ended
    }
    pub(super) fn heard(&self) -> &[Value] {
        &self.heard
    }
    /// The run's attested start: its first event, which must be `run.started`.
    pub(super) fn start(&self) -> Option<&Value> {
        self.heard.first().filter(|first| EventKind::of(first) == Some(EventKind::RunStarted))
    }
    /// The last event's `seq` and `ts`.
    pub(super) fn last(&self) -> (&Value, &Value) {
        (&self.last.0, &self.last.1)
    }
    pub(super) fn facts(&self) -> &Facts {
        &self.facts
    }
    pub(super) fn state(&self) -> AgentResult<Value> {
        self.state.clone()
    }
    pub(super) fn shadows(&self) -> &Arc<ShadowStrings> {
        &self.shadows
    }
    pub(super) fn kept_row(
        &mut self,
        verified: bool,
        make: impl FnOnce(&Self) -> Result<Option<Value>, AgentError>,
    ) -> AgentResult<Option<Value>> {
        if let Some((_, row)) = self.row.as_ref().filter(|(under, _)| *under == verified) {
            return Ok(row.clone());
        }
        let row = make(self)?;
        self.row = Some((verified, row.clone()));
        Ok(row)
    }
}

/// The runs the last read left, kept by the store that owns their journal.
#[derive(Default)]
pub(crate) struct RunReads(Mutex<HashMap<String, RunRead>>);

/// Held through a read, so two windows asking at once do the work once.
pub(super) struct KeptRuns<'s>(MutexGuard<'s, HashMap<String, RunRead>>);

impl<'s> KeptRuns<'s> {
    pub(super) fn of(store: &'s RuntimeStore) -> Self {
        Self(store.run_reads.0.lock().unwrap_or_else(PoisonError::into_inner))
    }

    /// The runs of `ids` that have not ended, up to date. A run not asked for is forgotten.
    pub(super) fn read<'a>(
        &mut self,
        store: &RuntimeStore,
        ids: impl Iterator<Item = &'a str>,
    ) -> AgentResult<Vec<(String, RunRead)>> {
        let mut before = std::mem::take(&mut *self.0);
        let mut runs = vec![];
        for id in ids {
            if let Some(run) = RunRead::read(store, id, before.remove(id))? {
                if !run.ended {
                    runs.push((id.to_owned(), run));
                }
            }
        }
        Ok(runs)
    }

    pub(super) fn keep(&mut self, runs: Vec<(String, RunRead)>) {
        self.0.extend(runs);
    }
}

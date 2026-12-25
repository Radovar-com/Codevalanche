//! Journal-order listings. Keep the same visibility rule for every consumer,
//! whether it needs just the header, the first event or the full projection.
use super::{kernel, unsigned_mutation, AgentError, AgentResult, Arc, HashMap, Index, RunIndex, RuntimeStore, Value};

impl Index {
    fn listed<'a>(&'a self, retired: &'a HashMap<String, u64>) -> impl Iterator<Item = &'a (String, RunIndex)> {
        self.runs.iter().filter(move |(id, run)| {
            !run.control && retired.get(id).copied() != Some(run.event_count as u64)
        })
    }
}

/// What `read_run_added` answers, all from the same committed index entry.
pub(crate) struct RunAdded {
    /// The events after the first `from`.
    pub events: Vec<Value>,
    /// The count the caller asked from, or 0 when the run holds fewer: read it anew.
    pub from: usize,
    /// The run's state now, `None` when nothing was added. Tool `stdout`/`stderr` are left out and
    /// each evidence entry keeps only its `toolCallId`.
    pub state: Option<Value>,
    pub shadows: Arc<crate::projection_legacy_strings::ShadowStrings>,
}

/// A run's state without the output bodies, which grow with the turn.
fn state_without_output(state: &Value) -> Value {
    let without = |value: &Value, keep: &dyn Fn(&str) -> bool| match value.as_object() {
        Some(fields) => {
            Value::Object(fields.iter().filter(|(key, _)| keep(key)).map(|(k, v)| (k.clone(), v.clone())).collect())
        }
        None => value.clone(),
    };
    let each = |rows: &Value, keep: &dyn Fn(&str) -> bool| {
        rows.as_array().map(|rows| rows.iter().map(|row| without(row, keep)).collect::<Value>())
    };
    let mut light = without(state, &|key| !matches!(key, "toolCalls" | "evidence"));
    if let Some(tools) = each(&state["toolCalls"], &|key| !matches!(key, "stdout" | "stderr")) {
        light["toolCalls"] = tools;
    }
    if let Some(evidence) = each(&state["evidence"], &|key| key == "toolCallId") {
        light["evidence"] = evidence;
    }
    light
}

impl RuntimeStore {
    /// The events a run gained after its first `from`, with its state. `None` for a run the store
    /// does not have. For a caller that keeps its own fold of a run still at work.
    pub(crate) fn read_run_added(&self, id: &str, from: usize) -> AgentResult<Option<RunAdded>> {
        let mut index = self.lock()?;
        self.hydrate_history(&mut index, id)?;
        let shadows = self.legacy.shadows()?;
        let Some(run) = index.positions.get(id).map(|i| &index.runs[*i].1).filter(|run| !run.events.is_empty()) else {
            return Ok(None);
        };
        let from = if from <= run.events.len() { from } else { 0 };
        let events = run.events[from..].to_vec();
        let state = if events.is_empty() { None } else { Some(state_without_output(run.complete()?.logic_view())) };
        Ok(Some(RunAdded { events, from, state, shadows }))
    }

    /// Kernel run projections in journal first-seen order; only durable events contribute.
    pub fn list_runs(&self) -> AgentResult<Vec<Value>> {
        let index = self.lock()?;
        let retired = self.legacy.retired()?;
        index.listed(&retired)
            .map(|(_, r)| r.complete()?.try_value())
            .collect::<AgentResult<Vec<_>>>()
    }
    /// Full listed state in index order. Only one run's details need to be
    /// expanded at a time. Keep the callback short, under the index lock.
    pub fn for_each_listed_run_state(&self, mut read: impl FnMut(&Value)) -> AgentResult<()> {
        self.for_each_listed_run(|projection| read(projection.logic_view()))
    }

    /// Scope, status and admission fields only. Terminal evidence and tools
    /// may be null. Use for_each_listed_run_state for full calculated state.
    pub fn for_each_listed_run_header(&self, mut read: impl FnMut(&Value)) -> AgentResult<()> {
        self.for_each_listed_policy(|projection| read(projection.logic_view()))
    }
    /// As `for_each_listed_run_state`, but a run's evidence and tools are unpacked only when
    /// `details` asks for them from its header (status, scope). Otherwise both may be null.
    pub(crate) fn for_each_listed_run_state_where(
        &self, details: impl Fn(&Value) -> bool, mut read: impl FnMut(&Value),
    ) -> AgentResult<()> {
        let index = self.lock()?;
        let retired = self.legacy.retired()?;
        for (_, run) in index.listed(&retired) {
            let header = run.projection.logic_view();
            if details(header) { read(run.complete()?.logic_view()) } else { read(header) }
        }
        Ok(())
    }
    /// The listed runs' ids, in the same order, for the runs whose state `keep` accepts
    /// (28 Nov 2026). Ten readers copied every run's whole projection to learn its id; one of
    /// them, `GET /agent/running`, is asked every 5 s while the window is open. `keep` runs
    /// with the index locked and must stay short.
    pub fn listed_run_ids_where(&self, keep: impl FnMut(&Value) -> bool) -> AgentResult<Vec<String>> {
        self.select_ids(keep, false)
    }
    pub(crate) fn listed_header_ids(&self, keep: impl FnMut(&Value) -> bool) -> AgentResult<Vec<String>> {
        self.select_ids(keep, true)
    }
    fn select_ids(&self, mut keep: impl FnMut(&Value) -> bool, headers: bool) -> AgentResult<Vec<String>> {
        let mut ids = Vec::new();
        let visit = |state: &Value| {
            if let Some(id) = state["runId"].as_str() {
                if keep(state) {
                    ids.push(id.to_owned());
                }
            }
        };
        if headers { self.for_each_listed_run_header(visit)? } else { self.for_each_listed_run_state(visit)? }
        Ok(ids)
    }
    /// Every listed run's id, in the same order.
    pub fn listed_run_ids(&self) -> AgentResult<Vec<String>> {
        self.listed_header_ids(|_| true)
    }
    /// Each listed run's complete projection, lent to `read` under the index lock.
    /// `read` must stay short and must not call the store.
    pub(crate) fn for_each_listed_run(&self, read: impl FnMut(&kernel::WireProjection)) -> AgentResult<()> {
        self.visit_projections(read, false)
    }
    pub(crate) fn for_each_listed_policy(&self, read: impl FnMut(&kernel::WireProjection)) -> AgentResult<()> {
        self.visit_projections(read, true)
    }
    fn visit_projections(&self, mut read: impl FnMut(&kernel::WireProjection), headers: bool) -> AgentResult<()> {
        let index = self.lock()?;
        let retired = self.legacy.retired()?;
        for (_, run) in index.listed(&retired) {
            if headers { read(&run.projection) } else { read(run.complete()?.as_ref()) }
        }
        Ok(())
    }
    /// The durable run-summary index's scope facts per run, in journal
    /// first-seen order (`recordCodevalancheAgentDurableRunSummaryEvent`):
    /// `runId`, `lastTs`, `terminal` (`run.finished`, `run.failed` or
    /// `run.cancelled` was written) and the latest `run.started` scope
    /// (`startedAt`, `workspaceId`, `workspaceRootRef`; null on a run whose first
    /// event is not `run.started` until one is). Read from the verified index,
    /// never a journal scan; an unavailable index refuses.
    pub fn run_summary_scopes(&self) -> AgentResult<Vec<Value>> {
        let index = self.lock()?;
        Ok(index
            .runs
            .iter()
            .filter(|(_, run)| run.event_count > 0 && !run.control)
            .map(|(_, run)| run.summary.clone())
            .collect())
    }
    /// Every listed run's first committed event (its `run.started` when it
    /// has one), runs in journal first-seen order. Owner, 9 Nov 2026: a run
    /// start and a recovery looked for an earlier admission by reading every
    /// run's history, one walk of the journal per old run, pinning each. A
    /// run's first event never changes, so each is read once (in one walk
    /// for all that are not held) and kept: about 1.6 kB a run.
    pub fn first_events_for_wire(&self) -> AgentResult<Vec<(String, kernel::WireEvent)>> {
        self.first_events_matching(|_| true)
    }

    /// Keep every candidate, in journal order. The caller still checks the
    /// digest, binding and legacy receipt before deciding whether to replay.
    pub(crate) fn admission_starts(
        &self,
        identity: &str,
        historical: Option<&str>,
    ) -> AgentResult<Vec<(String, kernel::WireEvent)>> {
        self.first_events_matching(|first| {
            let key = first["payload"]["admissionRequestId"].as_str();
            key == Some(identity) || (historical.is_some() && key == historical)
        })
    }

    fn first_events_matching(
        &self,
        matches: impl Fn(&Value) -> bool,
    ) -> AgentResult<Vec<(String, kernel::WireEvent)>> {
        let shadows = self.legacy.shadows()?;
        let (order, missing) = {
            let index = self.lock()?;
            let retired = self.legacy.retired()?;
            let mut cache = self.first_events.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut order = Vec::new();
            let mut missing = std::collections::HashSet::new();
            for (id, run) in index.listed(&retired) {
                if run.event_count == 0 {
                    continue;
                }
                order.push(id.clone());
                if cache.contains_key(id) {
                    continue;
                }
                match run.events.first().filter(|_| run.history_loaded) {
                    Some(first) => {
                        cache.insert(id.clone(), first.clone());
                    }
                    None => {
                        missing.insert(id.clone());
                    }
                }
            }
            (order, missing)
        };
        if !missing.is_empty() && !self.cache_indexed_starts(&missing, &shadows)? {
            let read = self.fold_runs_for_wire(&missing, |_, events| events.into_iter().next().map(|e| e.value))?;
            let mut cache = self.first_events.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            for (id, first) in read {
                if let Some(first) = first {
                    cache.insert(id, first);
                }
            }
        }
        let cache = self.first_events.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(order
            .into_iter()
            .filter_map(|id| {
                let first = cache.get(&id)?;
                // Keep even unrelated starts that would fail try_value, in
                // their original position relative to any matching receipt.
                if !matches(first)
                    && (shadows.is_empty()
                        || !crate::projection_legacy_strings::contains_shadows(first, &shadows))
                {
                    return None;
                }
                Some((id, kernel::WireEvent::new(first.clone(), shadows.clone())))
            })
            .collect())
    }
    /// A live view needs only the authorization binding at the start of each
    /// run. If the verified index is missing or changed, use the full walk.
    fn cache_indexed_starts(
        &self,
        missing: &std::collections::HashSet<String>,
        shadows: &Arc<crate::projection_legacy_strings::ShadowStrings>,
    ) -> AgentResult<bool> {
        self.require_verified()?;
        let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
        let asked = missing.clone();
        let plan = writer
            .exclusive(move |journal| journal.first_line_plan(&asked))
            .map_err(AgentError::from)?
            .map_err(AgentError::from)?;
        let Some(plan) = plan else { return Ok(false) };
        let generation = plan.generation;
        let expected = missing.iter().cloned().map(|id| (id, 1)).collect();
        let Some((_, starts)) = self.fold_planned(&plan, &expected, shadows, &|_, _| ())? else {
            return Ok(false);
        };
        let holds = writer
            .exclusive(move |journal| journal.line_plan_holds(generation))
            .map_err(AgentError::from)?
            .map_err(AgentError::from)?;
        if holds {
            self.first_events.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend(starts);
        }
        Ok(holds)
    }
    /// Loads and holds the named runs' histories in one walk, without the
    /// recent runs a person's first read brings along: a sweep that then reads
    /// each of them one by one costs one walk, not one per run.
    pub fn hold_runs(&self, ids: &std::collections::HashSet<String>) -> AgentResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut index = self.lock()?;
        self.hydrate_histories(&mut index, ids.iter().map(String::as_str), false)
    }
    /// The runs whose summary records an end (`run.finished`, `run.failed`
    /// or `run.cancelled` was written), read from the resident index without
    /// touching any history. Owner, 9 Nov 2026 (1.1.39: 0.7 -> 2.8 GB in the
    /// 20 s after boot): the startup sweeps asked every run's history to learn
    /// this, one walk of the journal per old run, each pinning it.
    pub fn ended_run_ids(&self) -> AgentResult<std::collections::HashSet<String>> {
        let index = self.lock()?;
        Ok(index
            .runs
            .iter()
            .filter(|(_, run)| !run.control && run.summary["terminal"] == true)
            .map(|(id, _)| id.clone())
            .collect())
    }
    /// The listed runs whose state `keep` accepts, copied, and how many runs are listed in all
    /// (28 Nov 2026). `list_runs_for_wire` copies every run's whole projection; a caller that
    /// needs one run, or only the runs still open, copied thousands of ended ones to drop them
    /// (the resume survey did it every minute). `keep` must stay short: it runs with the index
    /// locked, like `for_each_listed_run_state`'s reader.
    pub fn list_runs_for_wire_where(
        &self,
        keep: impl FnMut(&Value) -> bool,
    ) -> AgentResult<(Vec<kernel::WireProjection>, usize)> {
        self.select_projections(keep, false)
    }
    pub(crate) fn list_runs_matching_header(
        &self, keep: impl FnMut(&Value) -> bool,
    ) -> AgentResult<(Vec<kernel::WireProjection>, usize)> {
        self.select_projections(keep, true)
    }
    fn select_projections(
        &self, mut keep: impl FnMut(&Value) -> bool, headers: bool,
    ) -> AgentResult<(Vec<kernel::WireProjection>, usize)> {
        let index = self.lock()?;
        let retired = self.legacy.retired()?;
        let mut total = 0;
        let mut kept = Vec::new();
        for (_, run) in index.listed(&retired) {
            total += 1;
            if headers && !keep(run.projection.logic_view()) { continue }
            let projection = run.complete()?;
            if headers || keep(projection.logic_view()) {
                kept.push(projection.into_owned());
            }
        }
        Ok((kept, total))
    }
    pub fn list_runs_for_wire(&self) -> AgentResult<Vec<kernel::WireProjection>> {
        let index = self.lock()?;
        let retired = self.legacy.retired()?;
        index.listed(&retired)
            .map(|(_, r)| Ok(r.complete()?.into_owned()))
            .collect()
    }
}

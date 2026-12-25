//! What a Send worked out about the ended runs of a conversation, kept for the
//! next one. The handoff history used to copy and replay every earlier run at
//! each Send (0.4 s for 100 runs), though a run that ended never changes.
//!
//! Only the reader's own findings are kept (`RunMeta`, the window answers and
//! the accepted materials), never a run's events. They answer again only under
//! the exact name they were worked out under; anything less than certain
//! means the run is read again:
//! * the run's event count and the journal's `history_epoch` (an archive pass
//!   changes an ended run's events without changing their count), both asked
//!   of a journal that is verified clean at that moment;
//! * who asks: tenant, user, actor, workspace, conversation and project root;
//! * whether the steer receipts exist (steer proof is looked for only then);
//! * for the window, the destination and the model selected.
//!
//! The memory belongs to the store whose journal it describes, so it ends with it.
//! A rewritten past (a deleted chat's words leaving the journal) empties it at once.
//!
//! Lock order: the store empties it while holding its own index lock, so
//! nothing here may ask the store anything while the memory is locked.
use super::{
    handoff_history::{HistoryInputs, RunMeta},
    handoff_sources::HandoffSources,
    handoff_steer::STEER_DELIVERED_FORMAT,
};
use crate::{kernel::EventKind, projection::text, RuntimeStore};
use codevalanche_claude_adapter::STEER_WITHDRAWN_FORMAT;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    mem::size_of,
    sync::{Arc, Mutex},
};

/// Across all conversations. A usual run takes a few KB.
const MAX_RUNS: usize = 2048;
const MAX_BYTES: usize = 8 * 1024 * 1024;
/// A larger run (a very long prompt) is read again each time.
const MAX_RUN_BYTES: usize = 256 * 1024;
/// The models a conversation goes back and forth between.
const MAX_WINDOWS: usize = 4;

/// Names an ended run's events: equal names, equal events.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RunVersion {
    pub events: u64,
    pub epoch: u64,
}

impl RuntimeStore {
    pub fn handoff_facts(&self) -> &HandoffFacts {
        &self.handoff_facts
    }
    /// `None` unless the journal can vouch for the run right now.
    pub fn handoff_run_version(&self, run_id: &str) -> Option<RunVersion> {
        // The epoch after the count: an archive pass that ended in between
        // then shows as another name, never as the old one.
        let events = self.head_sequence(run_id).ok().filter(|count| *count > 0)?;
        let epoch = self.history_epoch();
        let truth = self.runtime_truth().ok()?;
        let verification = &truth["verification"];
        (verification["verified"] == true && verification["state"] == "clean").then_some(RunVersion { events, epoch })
    }
}

#[derive(PartialEq, Eq, Hash)]
struct Scope {
    tenant: String,
    user: String,
    actor: String,
    workspace: String,
    conversation: String,
    root: String,
    steer: bool,
}
type Key = (Arc<Scope>, String);
/// `handoff_window::run_window`'s answer.
pub(super) type Window = Option<(Value, Option<u64>)>;

struct WindowFact {
    destination: Value,
    model: String,
    window: Window,
}
struct RunFacts {
    meta: RunMeta,
    windows: Vec<WindowFact>,
    records: Vec<Value>,
    issues: Vec<Value>,
}
impl RunFacts {
    /// `None`: not known for this destination and model.
    fn window_for(&self, destination: &Value, model: &str) -> Option<Window> {
        if let Some(fact) = self.windows.iter().find(|fact| fact.model == model && fact.destination == *destination) {
            return Some(fact.window.clone());
        }
        // The reader looks for a window only in runs of the destination's own route.
        let elsewhere = ["harnessId", "connectionId", "driverId"].iter().any(|key| self.meta.destination[key] != destination[key]);
        elsewhere.then_some(None)
    }
    fn bytes(&self) -> usize {
        let meta = &self.meta;
        let texts = [&meta.local_body_limit, &meta.native_session_key, &meta.redacted_session_id, &meta.accepted_prompt]
            .into_iter()
            .flatten()
            .chain([&meta.user_created_at, &meta.assistant_created_at])
            .map(String::len)
            .sum::<usize>();
        let lists = meta.native_steer_evidence.iter().chain(&meta.changed_paths).map(|text| size_of::<String>() + text.len()).sum::<usize>();
        let windows = self
            .windows
            .iter()
            .map(|fact| {
                let entry = fact.window.as_ref().map_or(0, |(entry, _)| heap_bytes(entry));
                size_of::<WindowFact>() + heap_bytes(&fact.destination) + fact.model.len() + entry
            })
            .sum::<usize>();
        let materials = self.records.iter().chain(&self.issues).map(|value| size_of::<Value>() + heap_bytes(value)).sum::<usize>();
        size_of::<Self>() + heap_bytes(&meta.destination) + meta.delivery.as_ref().map_or(0, heap_bytes) + texts + lists + windows + materials
    }
}

/// Close to what the value holds on the heap.
fn heap_bytes(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        Value::Array(items) => items.iter().map(|item| size_of::<Value>() + heap_bytes(item)).sum(),
        Value::Object(fields) => {
            fields.iter().map(|(name, field)| size_of::<(String, Value)>() + 3 * size_of::<usize>() + name.len() + heap_bytes(field)).sum()
        }
        _ => 0,
    }
}

struct Entry {
    events: u64,
    /// The last read that used it.
    turn: u64,
    bytes: usize,
    facts: Arc<RunFacts>,
}
#[derive(Default)]
struct Kept {
    runs: HashMap<Key, Entry>,
    bytes: usize,
    epoch: u64,
    turn: u64,
    answered: u64,
}
impl Kept {
    /// A rewritten past ends everything worked out before it.
    fn at(&mut self, epoch: u64) -> bool {
        if epoch > self.epoch {
            self.runs.clear();
            self.bytes = 0;
            self.epoch = epoch;
        }
        epoch == self.epoch
    }
    fn remove(&mut self, key: &Key) -> Option<Entry> {
        let entry = self.runs.remove(key)?;
        self.bytes -= entry.bytes;
        Some(entry)
    }
}

/// How much is held, and how many runs were answered without being read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HandoffFactsUse {
    pub runs: usize,
    pub bytes: usize,
    pub answered: u64,
}

pub struct HandoffFacts {
    max_runs: usize,
    max_bytes: usize,
    kept: Mutex<Kept>,
}
impl Default for HandoffFacts {
    fn default() -> Self {
        Self::with_limits(MAX_RUNS, MAX_BYTES)
    }
}
impl HandoffFacts {
    fn with_limits(max_runs: usize, max_bytes: usize) -> Self {
        Self { max_runs, max_bytes, kept: Mutex::default() }
    }
    pub fn in_use(&self) -> Option<HandoffFactsUse> {
        let kept = self.kept.lock().ok()?;
        Some(HandoffFactsUse { runs: kept.runs.len(), bytes: kept.bytes, answered: kept.answered })
    }
    /// The journal's past was rewritten: `epoch` is the new one. Nothing kept
    /// before stays in memory, and a read begun before keeps nothing after.
    pub(crate) fn rewritten(&self, epoch: u64) {
        self.kept.lock().unwrap_or_else(std::sync::PoisonError::into_inner).at(epoch);
    }
    fn next_turn(&self) -> Option<u64> {
        let mut kept = self.kept.lock().ok()?;
        kept.turn += 1;
        Some(kept.turn)
    }
    fn find(&self, key: &Key, version: RunVersion, turn: u64, destination: &Value, model: &str) -> Option<(Arc<RunFacts>, Window)> {
        let mut kept = self.kept.lock().ok()?;
        if !kept.at(version.epoch) {
            return None;
        }
        let entry = kept.runs.get_mut(key).filter(|entry| entry.events == version.events)?;
        let window = entry.facts.window_for(destination, model)?;
        entry.turn = entry.turn.max(turn);
        let facts = entry.facts.clone();
        kept.answered += 1;
        Some((facts, window))
    }
    fn keep(&self, key: Key, version: RunVersion, turn: u64, mut facts: RunFacts) {
        let Ok(mut kept) = self.kept.lock() else { return };
        if !kept.at(version.epoch) {
            return;
        }
        if let Some(before) = kept.remove(&key).filter(|entry| entry.events == version.events) {
            let others = before
                .facts
                .windows
                .iter()
                .filter(|old| !facts.windows.iter().any(|new| new.model == old.model && new.destination == old.destination));
            let others = others
                .take(MAX_WINDOWS - 1)
                .map(|old| WindowFact { destination: old.destination.clone(), model: old.model.clone(), window: old.window.clone() })
                .collect::<Vec<_>>();
            facts.windows.extend(others);
        }
        let scope = &key.0;
        let names = [&scope.tenant, &scope.user, &scope.actor, &scope.workspace, &scope.conversation, &scope.root, &key.1];
        let bytes = facts.bytes() + names.into_iter().map(String::len).sum::<usize>() + size_of::<Scope>() + size_of::<Key>() + size_of::<Entry>();
        if bytes > MAX_RUN_BYTES {
            return;
        }
        while kept.runs.len() >= self.max_runs || kept.bytes + bytes > self.max_bytes {
            // The longest unused goes first, never what this read uses: a
            // conversation larger than the bound keeps a part of itself
            // instead of pushing it out at every read.
            let oldest = kept.runs.iter().filter(|(_, entry)| entry.turn < turn).min_by_key(|(_, entry)| entry.turn).map(|(key, _)| key.clone());
            let Some(oldest) = oldest else { return };
            kept.remove(&oldest);
        }
        kept.bytes += bytes;
        kept.runs.insert(key, Entry { events: version.events, turn, bytes, facts: Arc::new(facts) });
    }
}

enum Read {
    Kept(Arc<RunFacts>),
    New {
        /// The run's name before its events were read.
        version: Option<RunVersion>,
        found: Option<(RunMeta, Window)>,
    },
}

/// One read of a conversation's history over the memory.
pub(super) struct Reading<'a> {
    sources: &'a dyn HandoffSources,
    memory: Option<(&'a HandoffFacts, u64)>,
    scope: Arc<Scope>,
    destination: &'a Value,
    model: &'a str,
    /// Every run asked for, in the order of the materials.
    runs: Vec<(String, Read)>,
}
impl<'a> Reading<'a> {
    pub(super) fn new(input: &HistoryInputs<'a>, sources: &'a dyn HandoffSources, steer: bool) -> Self {
        let identity = input.identity;
        Self {
            sources,
            memory: sources.handoff_facts().and_then(|memory| Some((memory, memory.next_turn()?))),
            scope: Arc::new(Scope {
                tenant: identity.tenant_id.clone(),
                user: identity.user_id.clone(),
                actor: identity.actor_id.clone(),
                workspace: identity.workspace_id.clone(),
                conversation: identity.conversation_id.clone(),
                root: identity.workspace_root_ref.clone(),
                steer,
            }),
            destination: input.destination,
            model: input.selected_model_id,
            runs: Vec::new(),
        }
    }
    /// The run's facts, when what is kept is exactly what a read would find.
    pub(super) fn kept(&mut self, run_id: &str) -> Option<(RunMeta, Window)> {
        let (memory, turn) = self.memory?;
        let version = self.sources.run_version(run_id);
        let key = (self.scope.clone(), run_id.to_owned());
        let found = version.and_then(|version| memory.find(&key, version, turn, self.destination, self.model));
        let Some((facts, window)) = found else {
            self.runs.push((key.1, Read::New { version, found: None }));
            return None;
        };
        let meta = facts.meta.clone();
        self.runs.push((key.1, Read::Kept(facts)));
        Some((meta, window))
    }
    /// What the reader found in the events it just read.
    pub(super) fn found(&mut self, run_id: &str, events: &[Value], meta: &RunMeta, window: Window) {
        let Some((asked, Read::New { version: Some(version), found })) = self.runs.last_mut() else { return };
        let ended = events.last().and_then(EventKind::of).is_some_and(EventKind::ends_run);
        if asked.as_str() != run_id || !ended || version.events != events.len() as u64 {
            return;
        }
        // The steer reader asks only for these two: a message the agent took,
        // and one it gave back unread. Every other artifact is the run's own
        // text and is never copied here.
        let steers = |content: &&String| {
            serde_json::from_str::<Value>(content)
                .is_ok_and(|frame| frame["format"] == STEER_DELIVERED_FORMAT || frame["format"] == STEER_WITHDRAWN_FORMAT)
        };
        let meta = RunMeta {
            destination: meta.destination.clone(),
            actor_matches: meta.actor_matches,
            native_accepted: meta.native_accepted,
            native_cut_short: meta.native_cut_short,
            local_body_limit: meta.local_body_limit.clone(),
            native_session_key: meta.native_session_key.clone(),
            redacted_session_id: meta.redacted_session_id.clone(),
            delivery: meta.delivery.clone(),
            has_requested_attachments: meta.has_requested_attachments,
            native_steer_evidence: meta.native_steer_evidence.iter().filter(steers).cloned().collect(),
            changed_paths: meta.changed_paths.clone(),
            accepted_prompt: meta.accepted_prompt.clone(),
            user_created_at: meta.user_created_at.clone(),
            assistant_created_at: meta.assistant_created_at.clone(),
        };
        *found = Some((meta, window));
    }
    /// The materials of the runs just read, joined with the kept ones in the
    /// conversation's order; what was just read is kept.
    pub(super) fn finish(self, mut materials: Value) -> Value {
        let Self { sources, memory, scope, destination, model, runs } = self;
        let Some((memory, turn)) = memory.filter(|_| !runs.is_empty()) else { return materials };
        let mut read = HashMap::<String, (Vec<Value>, Vec<Value>)>::new();
        for record in take_list(&mut materials["records"]) {
            read.entry(text(&record["snapshot"]["scope"]["runId"]).to_owned()).or_default().0.push(record);
        }
        for issue in take_list(&mut materials["issues"]) {
            read.entry(text(&issue["runId"]).to_owned()).or_default().1.push(issue);
        }
        let (mut records, mut issues) = (Vec::new(), Vec::new());
        for (run_id, run) in runs {
            match run {
                Read::Kept(facts) => {
                    records.extend(facts.records.iter().cloned());
                    issues.extend(facts.issues.iter().cloned());
                }
                Read::New { version, found } => {
                    let own = read.remove(&run_id).unwrap_or_default();
                    // A proof the journal did not confirm is asked again.
                    let settled = !own.1.iter().any(|issue| issue["reason"] == "attachment_manifest_proof_invalid");
                    if let (Some(version), Some((meta, window)), true) = (version, found, settled) {
                        // Still the same events, in a journal still clean.
                        if sources.run_version(&run_id) == Some(version) {
                            let windows = vec![WindowFact { destination: destination.clone(), model: model.to_owned(), window }];
                            let facts = RunFacts { meta, windows, records: own.0.clone(), issues: own.1.clone() };
                            memory.keep((scope.clone(), run_id), version, turn, facts);
                        }
                    }
                    records.extend(own.0);
                    issues.extend(own.1);
                }
            }
        }
        json!({"records":records,"issues":issues})
    }
}
fn take_list(value: &mut Value) -> Vec<Value> {
    match value.take() {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

#[cfg(test)]
#[path = "handoff_facts_tests.rs"]
mod tests;

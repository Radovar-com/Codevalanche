//! Which queues a background wakeup still has to look at (#65), natively
//! (`workspacePromptQueueWorkIndex.ts`).
//!
//! A process-local record of where queue work can be, fed by the only writer
//! there is (`queue.rs` reports every ledger write AFTER it lands, also when it
//! failed). A wakeup plans either the `full` recovery scan (first wakeup of a
//! process, every ten minutes, after a clock jump, after the record lost track)
//! or a `targeted` visit of the queues written since plus the ones the last
//! wakeup found still holding work or could not read. It never decides what a
//! queue holds: every read the wakeup then does goes through the authority.
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

pub const RECOVERY_SCAN_INTERVAL_MS: i64 = 10 * 60_000;
const TOUCHED_CAP: usize = 4096;
const PRINCIPAL_CAP: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub workspace_id: String,
    /// A scheduling hint only, re-resolved by the authority before any decision.
    pub workspace_root: Option<String>,
    /// `None`: every queue of this workspace.
    pub conversation_id: Option<String>,
}
impl Target {
    fn key(&self) -> String {
        key_of(&self.workspace_id, self.conversation_id.as_deref())
    }
    pub fn to_value(&self) -> Value {
        json!({"workspaceId":self.workspace_id,"workspaceRoot":self.workspace_root,"conversationId":self.conversation_id})
    }
}
/// `JSON.stringify([workspaceId, conversationId])`.
fn key_of(workspace: &str, conversation: Option<&str>) -> String {
    codevalanche_projects::fs::json_stringify(&json!([workspace, conversation]), false)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Plan {
    Full { principal: String, epoch: u64 },
    Targeted { principal: String, epoch: u64, targets: Vec<Target> },
}
impl Plan {
    fn epoch(&self) -> u64 {
        match self {
            Plan::Full { epoch, .. } | Plan::Targeted { epoch, .. } => *epoch,
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Found {
    Work,
    Idle,
    Unknown,
}
#[derive(Clone, Debug)]
pub struct Outcome {
    pub workspace_id: String,
    pub workspace_root: Option<String>,
    pub conversation_id: Option<String>,
    pub outcome: Found,
}

#[derive(Clone)]
struct Entry {
    target: Target,
    epoch: u64,
}
/// Insertion-ordered map (JS `Map` semantics: re-setting a key keeps its place).
#[derive(Clone, Default)]
struct Ordered(Vec<(String, Entry)>);
impl Ordered {
    fn get(&self, key: &str) -> Option<&Entry> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    fn set(&mut self, key: String, value: Entry) {
        match self.0.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = value,
            None => self.0.push((key, value)),
        }
    }
    fn delete(&mut self, key: &str) {
        self.0.retain(|(k, _)| k != key);
    }
}
#[derive(Clone)]
struct Principal {
    recovered_at_ms: i64,
    seen_epoch: u64,
    active: Ordered,
}
#[derive(Default)]
pub struct WorkIndex {
    epoch: u64,
    reset_epoch: u64,
    touched: Ordered,
    principals: Vec<(String, Principal)>,
}

impl WorkIndex {
    /// A queue ledger was written (or a write was attempted). Without a
    /// workspace id the write cannot be targeted: every principal rescans.
    pub fn record_mutation(&mut self, workspace_id: Option<&str>, workspace_root: Option<&str>, conversation_id: &str) {
        self.epoch += 1;
        let Some(workspace_id) = workspace_id.filter(|id| !id.is_empty()) else {
            self.reset_epoch = self.epoch;
            return;
        };
        let target = Target {
            workspace_id: workspace_id.into(),
            workspace_root: workspace_root.map(str::to_owned),
            conversation_id: Some(conversation_id.into()),
        };
        let key = target.key();
        self.touched.delete(&key);
        self.touched.set(key, Entry { target, epoch: self.epoch });
        if self.touched.0.len() > TOUCHED_CAP {
            self.touched.0.clear();
            self.reset_epoch = self.epoch;
        }
    }
    fn principal(&self, name: &str) -> Option<&Principal> {
        self.principals.iter().find(|(k, _)| k == name).map(|(_, p)| p)
    }
    pub fn plan(&self, principal: &str, now_ms: i64) -> Plan {
        let epoch = self.epoch;
        let state = match self.principal(principal) {
            Some(state)
                if state.seen_epoch >= self.reset_epoch
                    && now_ms >= state.recovered_at_ms
                    && now_ms - state.recovered_at_ms < RECOVERY_SCAN_INTERVAL_MS =>
            {
                state
            }
            _ => return Plan::Full { principal: principal.into(), epoch },
        };
        let mut targets = Ordered::default();
        for (key, entry) in &state.active.0 {
            targets.set(key.clone(), entry.clone());
        }
        for (key, entry) in &self.touched.0 {
            if entry.epoch <= state.seen_epoch {
                continue;
            }
            // The writer's root is the newer word on where the queue is.
            let chosen = match targets.get(key) {
                Some(known) if entry.target.workspace_root.is_none() => known.clone(),
                _ => entry.clone(),
            };
            targets.set(key.clone(), chosen);
        }
        Plan::Targeted {
            principal: principal.into(),
            epoch,
            targets: targets.0.into_iter().map(|(_, e)| e.target).collect(),
        }
    }
    /// Records what a wakeup found. An incomplete `full` plan records nothing.
    pub fn commit(&mut self, principal: &str, plan: &Plan, complete: bool, outcomes: &[Outcome], now_ms: i64) {
        let plan_epoch = plan.epoch();
        let position = self.principals.iter().position(|(k, _)| k == principal);
        let mut state = match plan {
            Plan::Full { .. } => {
                if !complete {
                    return;
                }
                let previous = position.map(|i| self.principals[i].1.clone());
                let mut active = Ordered::default();
                // What a newer plan learned while this scan ran is newer than this scan.
                if let Some(previous) = &previous {
                    for (key, entry) in &previous.active.0 {
                        if entry.epoch > plan_epoch {
                            active.set(key.clone(), entry.clone());
                        }
                    }
                }
                if let Some(i) = position {
                    self.principals.remove(i);
                }
                Principal {
                    recovered_at_ms: now_ms,
                    seen_epoch: previous.map_or(0, |p| p.seen_epoch).max(plan_epoch),
                    active,
                }
            }
            Plan::Targeted { targets, .. } => {
                let Some(i) = position else { return };
                let mut state = self.principals.remove(i).1;
                state.seen_epoch = state.seen_epoch.max(plan_epoch);
                for target in targets {
                    let key = target.key();
                    if state.active.get(&key).is_none_or(|existing| existing.epoch <= plan_epoch) {
                        state.active.set(key, Entry { target: target.clone(), epoch: plan_epoch });
                    }
                }
                // Re-inserted at its old place below.
                state
            }
        };
        for outcome in outcomes {
            let key = key_of(&outcome.workspace_id, outcome.conversation_id.as_deref());
            let existing = state.active.get(&key).cloned();
            if existing.as_ref().is_some_and(|e| e.epoch > plan_epoch) {
                continue;
            }
            if outcome.outcome == Found::Idle {
                state.active.delete(&key);
            } else {
                let target = Target {
                    workspace_id: outcome.workspace_id.clone(),
                    conversation_id: outcome.conversation_id.clone(),
                    workspace_root: outcome
                        .workspace_root
                        .clone()
                        .or_else(|| existing.and_then(|e| e.target.workspace_root)),
                };
                state.active.set(key, Entry { target, epoch: plan_epoch });
            }
        }
        match (plan, position) {
            // A targeted plan keeps the principal's place; a full one moves it last.
            (Plan::Targeted { .. }, Some(i)) => self.principals.insert(i, (principal.into(), state)),
            _ => self.principals.push((principal.into(), state)),
        }
        while self.principals.len() > PRINCIPAL_CAP {
            self.principals.remove(0);
        }
    }
}

/// The process's one record (Node keeps it on `globalThis`).
pub fn global() -> &'static Mutex<WorkIndex> {
    static INDEX: OnceLock<Mutex<WorkIndex>> = OnceLock::new();
    INDEX.get_or_init(Default::default)
}
/// Called by every queue ledger write, after it landed or failed.
pub fn record_mutation(workspace_id: Option<&str>, workspace_root: Option<&str>, conversation_id: &str) {
    global()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .record_mutation(workspace_id, workspace_root, conversation_id);
}

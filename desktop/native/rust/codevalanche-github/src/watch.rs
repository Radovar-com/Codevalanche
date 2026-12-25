//! Pull request watch domain. All external work is supplied by ports; this
//! module never reads a profile, starts an agent, or runs a process. The host
//! schedules `nextTickAt`. A pending proposal requires explicit user review.
use chrono::{DateTime, TimeDelta, Utc};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
mod date;
mod proposal;
pub use proposal::{watch_fix_key, watch_fix_prompt};
pub mod persistence;

pub const WATCH_INTERVAL_MS: i64 = 60_000;
pub const RESTORE_STAGGER_MS: i64 = 2_000;
pub const WATCH_SCHEMA: &str = "codevalanche.desktop.pull-request-watches@1";

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn yes(value: &Value) -> bool {
    value.as_bool().unwrap_or(false)
}
fn string(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        s.to_owned()
    } else {
        value.to_string()
    }
}
fn checks(detail: &Value) -> Vec<&Value> {
    detail["checks"]["checks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|check| check["bucket"] == "failing")
        .collect()
}
pub fn watch_key(target: &Value) -> String {
    format!(
        "{}#{}",
        text(&target["workspaceId"]),
        string(&target["number"])
    )
}
pub fn watch_plan(detail: &Value, settings: &Value, memory: &Value) -> Value {
    let stop = |reason| json!({"action":"stop", "reason":reason});
    let wait = |reason| json!({"action":"wait", "reason":reason});
    if !yes(&settings["watchAndFixPullRequests"]) {
        return stop("watch_disabled");
    }
    if detail["state"] == "merged" {
        return stop("merged");
    }
    if detail["state"] == "closed" {
        return stop("closed");
    }
    let rollup = text(&detail["checks"]["rollup"]);
    let cause = if rollup == "failing" {
        Some("checks_failing")
    } else if rollup == "pending" {
        return wait("checks_pending");
    } else if detail["mergeability"] == "conflicting" {
        Some("conflicting")
    } else {
        None
    };
    if let Some(cause) = cause {
        let key = watch_fix_key(detail, cause);
        if memory["lastFixKey"] == key || memory["lastReceipt"] == key {
            return wait("fix_already_requested");
        }
        return json!({"action":"start_fix", "fixKey":key, "cause":cause,
            "prompt":watch_fix_prompt(detail,cause,text(&settings["watchInstructions"]))});
    }
    if !yes(&settings["autoMergeWhenReady"]) {
        return wait("auto_merge_off");
    }
    if yes(&detail["draft"]) {
        return wait("draft");
    }
    // Older summaries counted a neutral conclusion as a pass. Require the actual
    // success on this read before submitting a request for the observed commit.
    let summary = &detail["checks"];
    if rollup != "passing"
        || summary["passing"].as_u64().unwrap_or(0) == 0
        || !summary["checks"].as_array().is_some_and(|rows| {
            rows.iter().any(|row| row["state"] == "success")
                && rows.iter().all(|row| matches!(text(&row["state"]), "success" | "neutral" | "stale" | "skipped"))
        })
    {
        return wait("no_checks");
    }
    if detail["reviewDecision"] == "changes_requested" {
        return wait("review_changes_requested");
    }
    if detail["mergeability"] != "mergeable" {
        return wait("mergeability_unknown");
    }
    if yes(&memory["mergeAttempted"]) {
        return wait("merge_already_attempted");
    }
    json!({"action":"merge", "method":settings["pullRequestMergeMethod"]})
}
/// GitHub merges only this commit: one pushed after it was read is refused.
pub fn watch_merge_args(number: &Value, method: &str, head: &str) -> Value {
    json!(["pr", "merge", string(number), format!("--{method}"), "--match-head-commit", head])
}

pub trait WatchClock {
    fn now(&self) -> DateTime<Utc>;
}
/// A host may complete a save immediately or return the identity of an async
/// write. Coalesced saves can share an identity; complete all of them together
/// through `complete_persistence` when that write's newest snapshot settles.
#[derive(Clone, Debug)]
pub enum WatchSaveOutcome {
    Complete(bool),
    Pending(u64),
}
pub trait WatchStore {
    fn save(&mut self, entries: &[Value]) -> WatchSaveOutcome;
}
pub trait WatchProvider {
    fn get_pull_request(&mut self, target: &Value) -> Result<Value, WatchError>;
}
pub trait WatchSettings {
    fn resolve_settings(&mut self, target: &Value) -> Result<Value, WatchError>;
}
pub trait WatchMerger {
    fn merge_pull_request(&mut self, input: &Value) -> Result<(), WatchError>;
}
pub trait WatchWorkspaceResolver {
    fn resolve_workspace(&mut self, entry: &Value) -> Value;
}

#[derive(Clone, Debug)]
pub struct WatchError {
    pub code: String,
    pub message: String,
}
impl WatchError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct TickToken {
    key: String,
    generation: u64,
    pub target: Value,
}
struct Entry {
    target: Value,
    status: Value,
    generation: u64,
    ticking: bool,
}

/// A merge request is returned only after the read's generation has been
/// checked. Complete it with `complete_merge`; fix requests need no executor.
pub struct TickCompletion {
    pub status: Value,
    pub merge_request: Option<Value>,
}
/// Workspace resolution may await outside the registry's lock. A token captures
/// the prior entry identity so a subsequent Start/Stop wins over a late result.
pub struct RestoreToken {
    pub entry: Value,
    prior_generation: Option<u64>,
}
pub struct RestoreSession {
    entries: Vec<Value>,
    cursor: usize,
    restored: i64,
    dropped: i64,
    kept: i64,
}
pub struct WatchRegistry {
    entries: Vec<(String, Entry)>,
    current: BTreeMap<String, u64>,
    order: Vec<String>,
    dormant_entries: BTreeMap<String, Value>,
    clock: Box<dyn WatchClock>,
    store: Option<Box<dyn WatchStore>>,
    interval_ms: i64,
    restore_stagger_ms: i64,
    generation: u64,
    persistence_armed: bool,
    last_persisted: Option<Value>,
    last_persist_outcome: Option<bool>,
    persist_generation: u64,
    pending_persistence: BTreeMap<u64, Vec<(u64, Value)>>,
}
impl WatchRegistry {
    pub fn new(
        clock: Box<dyn WatchClock>,
        store: Option<Box<dyn WatchStore>>,
        interval_ms: i64,
        restore_stagger_ms: i64,
    ) -> Self {
        Self {
            entries: vec![],
            current: BTreeMap::new(),
            order: vec![],
            dormant_entries: BTreeMap::new(),
            clock,
            store,
            interval_ms,
            restore_stagger_ms,
            generation: 0,
            persistence_armed: false,
            last_persisted: None,
            last_persist_outcome: Some(true),
            persist_generation: 0,
            pending_persistence: BTreeMap::new(),
        }
    }
    fn now(&self) -> String {
        iso(self.clock.now())
    }
    fn after(&self, ms: i64) -> String {
        iso(self.clock.now() + TimeDelta::milliseconds(ms))
    }
    fn index(&self, target: &Value) -> Option<usize> {
        let generation = self.current.get(&watch_key(target))?;
        self.entries
            .iter()
            .position(|(_, entry)| entry.generation == *generation)
    }
    fn token_index(&self, token: &TickToken) -> Option<usize> {
        self.entries
            .iter()
            .position(|(key, entry)| key == &token.key && entry.generation == token.generation)
    }
    fn live_index(&self, token: &TickToken) -> Option<usize> {
        self.token_index(token).filter(|index| {
            self.current.get(&token.key) == Some(&token.generation)
                && yes(&self.entries[*index].1.status["active"])
        })
    }
    fn record(&mut self, index: usize, action: &str, reason: &str, detail: Value) {
        let record = json!({"at":self.now(), "action":action, "reason":reason, "detail":detail});
        let history = self.entries[index].1.status["history"]
            .as_array_mut()
            .unwrap();
        history.push(record);
        if history.len() > 40 {
            history.remove(0);
        }
    }
    fn deactivate(&mut self, index: usize, reason: &str) {
        self.entries[index].1.status["active"] = json!(false);
        self.entries[index].1.status["nextTickAt"] = Value::Null;
        self.record(index, "stopped", reason, Value::Null);
    }
    fn schedule(&mut self, index: usize, delay_ms: i64) {
        if yes(&self.entries[index].1.status["active"]) {
            self.entries[index].1.status["nextTickAt"] = json!(self.after(delay_ms));
        }
    }
    fn create_entry(&mut self, target: &Value, kept: Option<&Value>, restored: bool) -> usize {
        self.generation += 1;
        let null = Value::Null;
        let kept = kept.unwrap_or(&null);
        let started = if restored && kept["startedAt"].is_string() {
            kept["startedAt"].clone()
        } else {
            json!(self.now())
        };
        let mut status = json!({"workspaceId":target["workspaceId"], "number":target["number"], "active":true,
            "startedAt":started, "lastTickAt":null,"nextTickAt":null,"lastObservation":null,"lastPlan":null,
            "pendingFix":null,"conversationId":kept["conversationId"],"merged":null,"lastError":null,"history":[],
            "memory":{"lastFixKey":kept["lastFixKey"],"mergeAttempted":yes(&kept["mergeAttempted"])}});
        if kept["lastFixKey"].is_string() {
            status["memory"]["lastReceipt"] = kept["lastFixKey"].clone();
        }
        if target["scopeHash"].is_string() {
            status["scopeHash"] = target["scopeHash"].clone();
            status["conversationId"] = target["conversationId"].clone();
        }
        let entry = Entry {
            target: target.clone(),
            status,
            generation: self.generation,
            ticking: false,
        };
        let key = watch_key(target);
        if !self.current.contains_key(&key) {
            self.order.push(key.clone());
        }
        self.current.insert(key.clone(), self.generation);
        // An asynchronous tick captures its original entry, even after a new
        // watch replaces the map value. Retain it until that tick settles.
        self.entries.retain(|(key, entry)| {
            entry.ticking || self.current.get(key) == Some(&entry.generation)
        });
        self.entries.push((key, entry));
        self.entries.len() - 1
    }
    pub fn start(&mut self, target: &Value) -> Value {
        if let Some(index) = self.index(target) {
            if yes(&self.entries[index].1.status["active"]) {
                return self.entries[index].1.status.clone();
            }
        }
        let kept = self.dormant_entries.remove(&watch_key(target));
        let index = self.create_entry(target, kept.as_ref(), false);
        self.record(index, "started", "requested", Value::Null);
        self.schedule(index, 0);
        self.persist();
        self.entries[index].1.status.clone()
    }
    pub fn stop(&mut self, target: &Value) -> Value {
        let Some(index) = self.index(target) else {
            return Value::Null;
        };
        if yes(&self.entries[index].1.status["active"]) {
            self.deactivate(index, "requested");
        }
        self.persist();
        self.entries[index].1.status.clone()
    }
    pub fn status(&self, target: &Value) -> Value {
        self.index(target)
            .map(|index| self.entries[index].1.status.clone())
            .unwrap_or(Value::Null)
    }
    pub fn list(&self, workspace_id: &str) -> Value {
        Value::Array(
            self.order
                .iter()
                .filter_map(|key| {
                    let generation = self.current.get(key)?;
                    self.entries
                        .iter()
                        .find(|(_, entry)| entry.generation == *generation)
                        .filter(|(_, entry)| entry.target["workspaceId"] == workspace_id)
                        .map(|(_, entry)| entry.status.clone())
                })
                .collect(),
        )
    }
    pub fn set_conversation(&mut self, target: &Value, conversation_id: &str) -> Value {
        let Some(index) = self.index(target) else {
            return Value::Null;
        };
        if self.entries[index].1.status["conversationId"].is_string() {
            return self.entries[index].1.status.clone();
        }
        self.entries[index].1.status["conversationId"] = json!(conversation_id);
        self.persist();
        self.entries[index].1.status.clone()
    }
    /// Bind an unlinked legacy watch only upon explicit review.
    pub fn bind_proposal(&mut self, target: &Value, prompt: &Value) -> Value {
        let Some(index) = self.index(target) else { return Value::Null };
        let entry = &mut self.entries[index].1;
        entry.status["pendingFix"]["prompt"] = prompt.clone();
        if entry.status["scopeHash"].is_null() {
            entry.target = target.clone();
            entry.status["scopeHash"] = target["scopeHash"].clone();
            entry.status["conversationId"] = target["conversationId"].clone();
        }
        self.persist();
        self.entries[index].1.status.clone()
    }
    pub fn acknowledge_fix(&mut self, target: &Value, fix_key: &str, run_id: Value) -> Value {
        let Some(index) = self.index(target) else {
            return Value::Null;
        };
        let pending = &self.entries[index].1.status["pendingFix"];
        if pending.is_null() || pending["fixKey"] != fix_key || !pending["acknowledgedAt"].is_null()
        {
            return self.entries[index].1.status.clone();
        }
        let cause = text(&pending["cause"]).to_owned();
        let before = self.entries[index].1.status.clone();
        self.entries[index].1.status["memory"]["lastReceipt"] = json!(fix_key);
        self.entries[index].1.status["pendingFix"]["acknowledgedAt"] = json!(self.now());
        self.entries[index].1.status["pendingFix"]["runId"] = run_id.clone();
        let description = if text(&run_id).is_empty() {
            Value::Null
        } else {
            json!(format!("run {}", text(&run_id)))
        };
        self.record(index, "fix_acknowledged", &cause, description);
        self.persist();
        if self.when_persisted() == Some(false) {
            // The desktop store is synchronous. Leave the proposal retryable
            // when the receipt could not survive a restart.
            self.entries[index].1.status = before;
        }
        self.entries[index].1.status.clone()
    }
    pub fn begin_tick(&mut self, target: &Value) -> Option<TickToken> {
        let index = self.index(target)?;
        let entry = &mut self.entries[index].1;
        if !yes(&entry.status["active"]) || entry.ticking {
            return None;
        }
        entry.ticking = true;
        Some(TickToken {
            key: watch_key(target),
            generation: entry.generation,
            target: entry.target.clone(),
        })
    }
    pub fn complete_read(
        &mut self,
        token: &TickToken,
        read: Result<(Value, Value), WatchError>,
    ) -> TickCompletion {
        let Some(index) = self.token_index(token) else {
            return TickCompletion {
                status: self.status(&token.target),
                merge_request: None,
            };
        };
        let (detail, settings) = match read {
            Ok(value) => value,
            Err(error) => {
                self.entries[index].1.status["lastTickAt"] = json!(self.now());
                self.entries[index].1.status["lastError"] = json!(error.message);
                if error.code == "pull_request_not_found" {
                    self.record(
                        index,
                        "error",
                        "pull_request_not_found",
                        json!(error.message),
                    );
                    self.deactivate(index, "pull_request_not_found");
                } else {
                    self.record(index, "error", "read_failed", json!(error.message));
                    self.schedule(index, self.interval_ms);
                }
                self.entries[index].1.ticking = false;
                self.persist();
                return TickCompletion {
                    status: self.entries[index].1.status.clone(),
                    merge_request: None,
                };
            }
        };
        if self.live_index(token).is_none() {
            self.entries[index].1.ticking = false;
            let current = self.status(&token.target);
            let status = if current.is_null() {
                self.entries[index].1.status.clone()
            } else {
                current
            };
            self.persist();
            return TickCompletion {
                status,
                merge_request: None,
            };
        }
        // One try is for one commit: with a newer one GitHub may answer otherwise.
        let memory = &mut self.entries[index].1.status["memory"];
        if yes(&memory["mergeAttempted"]) && memory["mergeHead"].is_string() && memory["mergeHead"] != detail["headSha"] {
            memory["mergeAttempted"] = json!(false);
        }
        let plan = watch_plan(&detail, &settings, &self.entries[index].1.status["memory"]);
        let pending = &self.entries[index].1.status["pendingFix"];
        if !pending.is_null()
            && !(plan["action"] == "wait" && plan["reason"] == "fix_already_requested"
                && pending["fixKey"] == watch_fix_key(&detail, text(&pending["cause"])))
        {
            self.entries[index].1.status["pendingFix"] = Value::Null;
            self.entries[index].1.status["memory"]["lastFixKey"] =
                self.entries[index].1.status["memory"]["lastReceipt"].clone();
        }
        self.entries[index].1.status["lastTickAt"] = json!(self.now());
        self.entries[index].1.status["lastError"] = Value::Null;
        self.entries[index].1.status["lastPlan"] = plan.clone();
        self.entries[index].1.status["lastObservation"] = json!({"state":detail["state"],"draft":detail["draft"],
            "checksRollup":detail["checks"]["rollup"],"failingChecks":checks(&detail).iter().map(|check|check["name"].clone()).collect::<Vec<_>>(),
            "mergeability":detail["mergeability"],"reviewDecision":detail["reviewDecision"],"updatedAtIso":detail["updatedAtIso"]});
        match text(&plan["action"]) {
            "stop" => {
                self.record(index, "stop", text(&plan["reason"]), Value::Null);
                self.deactivate(index, text(&plan["reason"]));
            }
            "wait" => {
                self.record(index, "wait", text(&plan["reason"]), Value::Null);
                self.schedule(index, self.interval_ms);
            }
            "start_fix" => {
                self.entries[index].1.status["memory"]["lastFixKey"] = plan["fixKey"].clone();
                self.entries[index].1.status["pendingFix"] = json!({"fixKey":plan["fixKey"],"cause":plan["cause"],"prompt":plan["prompt"],
                    "requestedAt":self.now(),"acknowledgedAt":null,"runId":null});
                self.record(
                    index,
                    "start_fix",
                    text(&plan["cause"]),
                    json!("awaiting review"),
                );
                self.schedule(index, self.interval_ms);
            }
            "merge" => {
                self.entries[index].1.status["memory"]["mergeAttempted"] = json!(true);
                self.entries[index].1.status["memory"]["mergeHead"] = detail["headSha"].clone();
                let mut request = self.entries[index].1.target.clone();
                request["method"] = plan["method"].clone();
                request["headSha"] = detail["headSha"].clone();
                return TickCompletion {
                    status: self.entries[index].1.status.clone(),
                    merge_request: Some(request),
                };
            }
            _ => unreachable!(),
        }
        self.entries[index].1.ticking = false;
        self.persist();
        TickCompletion {
            status: self.entries[index].1.status.clone(),
            merge_request: None,
        }
    }
    pub fn complete_merge(&mut self, token: &TickToken, result: Result<(), WatchError>) -> Value {
        let Some(index) = self.token_index(token) else {
            return self.status(&token.target);
        };
        let method = self.entries[index].1.status["lastPlan"]["method"].clone();
        match result {
            Ok(()) => {
                self.entries[index].1.status["merged"] = json!({"at":self.now(),"method":method});
                self.record(index, "merge", text(&method), Value::Null);
                self.deactivate(index, "merged");
            }
            Err(error) => {
                self.entries[index].1.status["lastError"] = json!(error.message);
                self.record(index, "error", "merge_failed", json!(error.message));
                self.schedule(index, self.interval_ms);
            }
        }
        self.entries[index].1.ticking = false;
        self.persist();
        self.entries[index].1.status.clone()
    }
    /// Convenience for synchronous ports. Async hosts release their registry
    /// lock while reading and use begin_tick/complete_read/complete_merge so
    /// Stop and replacement can take effect while a request is in flight.
    pub fn tick(
        &mut self,
        target: &Value,
        provider: &mut dyn WatchProvider,
        settings: &mut dyn WatchSettings,
        merger: &mut dyn WatchMerger,
    ) -> Value {
        let Some(token) = self.begin_tick(target) else {
            return self.status(target);
        };
        let detail = provider.get_pull_request(&json!({"repositoryPath":token.target["repositoryPath"],"number":token.target["number"]}));
        let resolved = settings.resolve_settings(&token.target);
        let read = detail.and_then(|detail| resolved.map(|settings| (detail, settings)));
        let completion = self.complete_read(&token, read);
        if let Some(request) = completion.merge_request {
            self.complete_merge(&token, merger.merge_pull_request(&request))
        } else {
            completion.status
        }
    }
    pub fn dormant(&self) -> Value {
        Value::Array(sort_entries(
            self.dormant_entries.values().cloned().collect(),
        ))
    }
    pub fn snapshot(&self) -> Vec<Value> {
        let mut kept = self.dormant_entries.clone();
        for (key, entry) in &self.entries {
            if self.current.get(key) != Some(&entry.generation)
                || !yes(&entry.status["active"])
                || text(&entry.target["tenantId"]).is_empty()
            {
                continue;
            }
            let fix_key = &entry.status["memory"]["lastReceipt"];
            let mut row = json!({"tenantId":entry.target["tenantId"],"workspaceId":entry.target["workspaceId"],"number":entry.target["number"],
                "conversationId":entry.status["conversationId"],"startedAt":entry.status["startedAt"],"lastFixKey":fix_key,"mergeAttempted":entry.status["memory"]["mergeAttempted"]});
            if entry.status["scopeHash"].is_string() {
                row["scopeHash"] = entry.status["scopeHash"].clone();
            }
            kept.insert(key.clone(), row);
        }
        sort_entries(kept.into_values().collect())
    }
    fn persist(&mut self) {
        if !self.persistence_armed || self.store.is_none() {
            return;
        }
        let snapshot = self.snapshot();
        let serialized = Value::Array(snapshot.clone());
        if self.last_persisted.as_ref() == Some(&serialized) {
            return;
        }
        self.last_persisted = Some(serialized.clone());
        self.persist_generation += 1;
        match self.store.as_mut().unwrap().save(&snapshot) {
            WatchSaveOutcome::Complete(landed) => {
                self.last_persist_outcome = Some(landed);
                if !landed {
                    self.last_persisted = None;
                }
            }
            WatchSaveOutcome::Pending(id) => {
                self.last_persist_outcome = None;
                self.pending_persistence
                    .entry(id)
                    .or_default()
                    .push((self.persist_generation, serialized));
            }
        }
    }
    /// None means that the most recent save is still in flight. A host awaits
    /// its write port before reporting the Start/Stop as durably completed.
    pub fn when_persisted(&self) -> Option<bool> {
        self.last_persist_outcome
    }
    pub fn complete_persistence(&mut self, id: u64, landed: bool) {
        if let Some(saves) = self.pending_persistence.remove(&id) {
            for (generation, snapshot) in saves {
                if !landed && self.last_persisted.as_ref() == Some(&snapshot) {
                    self.last_persisted = None;
                }
                if generation == self.persist_generation {
                    self.last_persist_outcome = Some(landed);
                }
            }
        }
    }
    pub fn begin_restore(&mut self, entries: &[Value]) -> RestoreSession {
        if self.last_persisted.is_none() {
            self.last_persisted = Some(Value::Array(sort_entries(entries.to_vec())));
        }
        RestoreSession {
            entries: entries.to_vec(),
            cursor: 0,
            restored: 0,
            dropped: 0,
            kept: 0,
        }
    }
    pub fn next_restore(&mut self, session: &mut RestoreSession) -> Option<RestoreToken> {
        while session.cursor < session.entries.len() {
            let persisted = session.entries[session.cursor].clone();
            session.cursor += 1;
            let key = watch_key(&persisted);
            if self
                .index(&persisted)
                .is_some_and(|index| yes(&self.entries[index].1.status["active"]))
            {
                self.dormant_entries.remove(&key);
                continue;
            }
            return Some(RestoreToken {
                entry: persisted,
                prior_generation: self.current.get(&key).copied(),
            });
        }
        None
    }
    pub fn complete_restore(
        &mut self,
        session: &mut RestoreSession,
        token: RestoreToken,
        resolution: Value,
    ) {
        let persisted = &token.entry;
        let key = watch_key(persisted);
        if self.current.get(&key).copied() != token.prior_generation
            || self
                .index(persisted)
                .is_some_and(|index| yes(&self.entries[index].1.status["active"]))
        {
            self.dormant_entries.remove(&key);
            return;
        }
        match text(&resolution["kind"]) {
            "gone" => {
                self.dormant_entries.remove(&key);
                session.dropped += 1;
            }
            "found" => {
                self.dormant_entries.remove(&key);
                let mut target = json!({"workspaceId":persisted["workspaceId"],"repositoryPath":resolution["repositoryPath"],"number":persisted["number"],"tenantId":persisted["tenantId"]});
                if persisted["scopeHash"].is_string() {
                    target["scopeHash"] = persisted["scopeHash"].clone();
                    target["conversationId"] = persisted["conversationId"].clone();
                }
                let index = self.create_entry(&target, Some(persisted), true);
                self.record(index, "started", "restored", Value::Null);
                self.schedule(index, session.restored * self.restore_stagger_ms);
                session.restored += 1;
            }
            _ => {
                self.dormant_entries.insert(key, persisted.clone());
                session.kept += 1;
            }
        }
    }
    pub fn finish_restore(&mut self, session: RestoreSession) -> Value {
        self.persistence_armed = true;
        self.persist();
        json!({"restored":session.restored,"dropped":session.dropped,"kept":session.kept})
    }
    /// Convenience for synchronous workspace resolution. Async hosts use the
    /// staged restore methods and always finish_restore, including when a
    /// resolver cannot decide yet (complete it with kind "unknown").
    pub fn restore(
        &mut self,
        entries: &[Value],
        resolver: &mut dyn WatchWorkspaceResolver,
    ) -> Value {
        let mut session = self.begin_restore(entries);
        while let Some(token) = self.next_restore(&mut session) {
            let resolution = resolver.resolve_workspace(&token.entry);
            self.complete_restore(&mut session, token, resolution);
        }
        self.finish_restore(session)
    }
    pub fn dispose(&mut self) {
        for (_, entry) in &mut self.entries {
            entry.status["active"] = json!(false);
            entry.status["nextTickAt"] = Value::Null;
        }
        self.entries.retain(|(_, entry)| entry.ticking);
        self.current.clear();
        self.order.clear();
        self.dormant_entries.clear();
        self.persistence_armed = false;
    }
}

fn iso(date: DateTime<Utc>) -> String {
    date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn js_trim(value: &str) -> &str {
    value.trim_matches(|ch: char| ch.is_whitespace() && ch != '\u{0085}' || ch == '\u{FEFF}')
}
fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}
fn bounded(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty()
            && utf16_len(s) <= max
            && js_trim(s) == s
            && !s.chars().any(|ch| ch < '\u{20}' || ch == '\u{7f}')
    })
}
fn identifier(value: &Value, tenant: bool) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 128
            && s.as_bytes()[0].is_ascii_alphanumeric()
            && s.bytes().all(|ch| {
                ch.is_ascii_alphanumeric() || b"._-".contains(&ch) || (tenant && ch == b':')
            })
    })
}
fn read_entry(row: &Value) -> bool {
    let Some(object) = row.as_object() else {
        return false;
    };
    let keys = [
        "conversationId",
        "lastFixKey",
        "mergeAttempted",
        "number",
        "startedAt",
        "tenantId",
        "workspaceId",
    ];
    let scoped = object.contains_key("scopeHash");
    if scoped && (!bounded(&row["conversationId"], 96) || !row["scopeHash"].as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))) {
        return false;
    }
    if object.len() != keys.len() + usize::from(scoped) || keys.iter().any(|key| !object.contains_key(*key)) {
        return false;
    }
    identifier(&row["tenantId"], true)
        && identifier(&row["workspaceId"], false)
        && row["number"].as_f64().is_some_and(|number| {
            number.fract() == 0.0 && (1.0..=1_000_000_000.0).contains(&number)
        })
        && (row["conversationId"].is_null() || bounded(&row["conversationId"], 96))
        && row["startedAt"]
            .as_str()
            .is_some_and(|s| utf16_len(s) <= 64 && valid_date(s))
        && (row["lastFixKey"].is_null() || bounded(&row["lastFixKey"], 1000))
        && row["mergeAttempted"].is_boolean()
}
fn valid_date(s: &str) -> bool {
    date::valid_date(s)
}
pub fn read_document(raw: &str) -> Value {
    let error = |reason| json!({"ok":false,"reason":reason});
    if utf16_len(raw) > 256 * 1024 {
        return error("too_large");
    }
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return error("not_json");
    };
    if !parsed.is_object()
        || parsed["schema"] != WATCH_SCHEMA
        || !parsed["savedAt"].is_string()
        || !parsed["watches"].is_array()
    {
        return error("wrong_schema");
    }
    let rows = parsed["watches"].as_array().unwrap();
    if rows.len() > 200 {
        return error("too_many_entries");
    }
    // Ș6 (28 Nov 2026): one entry this build cannot read (a newer build, a hand edit) or a second
    // copy of one is left out alone. Before, it made the whole list read as empty, and the next
    // save wrote over every other watched pull request. `skipped` says how many were left out, so
    // the caller keeps the file as it was (see [load_document]).
    let mut seen = HashSet::new();
    let entries = rows
        .iter()
        .filter(|row| read_entry(row) && seen.insert(watch_key(row)))
        .cloned()
        .collect::<Vec<_>>();
    if entries.is_empty() && !rows.is_empty() {
        return error("invalid_entry");
    }
    json!({"ok":true,"entries":entries,"skipped":rows.len() - entries.len()})
}
/// The watches stored at `path`, and whether the file was not read whole (damaged, too large,
/// another schema, an entry left out). Such a file must be kept aside ([keep_aside]) before the
/// next save, which writes only what was read (Ș6, 28 Nov 2026). Nothing is copied here: a start
/// that saves nothing leaves no copy behind.
pub fn load_document(path: &std::path::Path) -> (Vec<Value>, bool) {
    let raw = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (vec![], false),
        Err(_) => return (vec![], true),
    };
    let read = read_document(&String::from_utf8_lossy(&raw));
    let whole = read["ok"] == true && read["skipped"].as_u64() == Some(0);
    (read["entries"].as_array().cloned().unwrap_or_default(), !whole)
}
/// Keeps the file at `path` as one copy beside it, `<name>.corrupt`; `false` when that copy could
/// not be made, and then the caller must not save (FINAL-8b). Older `<name>.corrupt-<ms>-<pid>`
/// copies with the same bytes, which the first FINAL-8 made at every start, are removed: one copy.
pub fn keep_aside(path: &std::path::Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else { return false };
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let aside = path.with_file_name(format!("{name}.corrupt"));
    if aside.is_dir() || codevalanche_fs_atomic::atomic::replace_file(&aside, &bytes).is_err() {
        return false;
    }
    if let Some(dir) = path.parent().and_then(|d| std::fs::read_dir(d).ok()) {
        let legacy = format!("{name}.corrupt-");
        for entry in dir.filter_map(|e| e.ok()) {
            let same = entry.file_name().to_string_lossy().starts_with(&legacy)
                && std::fs::read(entry.path()).is_ok_and(|old| old == bytes);
            if same {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    true
}
/// One save of the watches: a file not read whole is kept aside first, once; when that copy
/// fails nothing is written, so the file is never written over unkept.
pub fn save_kept(path: &std::path::Path, aside_pending: &mut bool, write: impl FnOnce() -> bool) -> bool {
    if *aside_pending && path.exists() {
        if !keep_aside(path) {
            return false;
        }
    }
    *aside_pending = false;
    write()
}
pub fn sort_entries(mut entries: Vec<Value>) -> Vec<Value> {
    entries.sort_by(|a, b| {
        identifier_cmp(text(&a["tenantId"]), text(&b["tenantId"]))
            .then_with(|| identifier_cmp(text(&a["workspaceId"]), text(&b["workspaceId"])))
            .then_with(|| {
                a["number"]
                    .as_f64()
                    .partial_cmp(&b["number"].as_f64())
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    entries
}
// IDs are restricted to ASCII letters, digits and ._:-. For this alphabet,
// en-US localeCompare has punctuation and letters at its primary level, then
// lower-case before upper-case at the tertiary level. Compare whole primary
// strings before considering case, preserving prefix and mixed-case ordering.
fn identifier_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    let primary = |ch: u8| match ch.to_ascii_lowercase() {
        b'_' => 1,
        b'-' => 2,
        b':' => 3,
        b'.' => 4,
        ch => ch,
    };
    left.bytes()
        .map(primary)
        .cmp(right.bytes().map(primary))
        .then_with(|| {
            left.bytes()
                .map(|ch| ch.is_ascii_uppercase())
                .cmp(right.bytes().map(|ch| ch.is_ascii_uppercase()))
        })
}
pub fn serialize(entries: &[Value], saved_at: &str) -> String {
    let mut out = format!(
        "{{\n  \"schema\": {},\n  \"savedAt\": {},\n  \"watches\": [",
        json!(WATCH_SCHEMA),
        json!(saved_at)
    );
    let entries = sort_entries(entries.to_vec());
    if !entries.is_empty() {
        out.push('\n');
    }
    let keys = [
        "tenantId",
        "workspaceId",
        "number",
        "conversationId",
        "startedAt",
        "lastFixKey",
        "mergeAttempted",
    ];
    for (index, entry) in entries.iter().enumerate() {
        out.push_str("    {\n");
        if entry["scopeHash"].is_string() {
            out.push_str(&format!("      \"scopeHash\": {},\n", entry["scopeHash"]));
        }
        for (field, key) in keys.iter().enumerate() {
            out.push_str(&format!(
                "      \"{key}\": {}{}\n",
                entry[*key],
                if field + 1 < keys.len() { "," } else { "" }
            ));
        }
        out.push_str(if index + 1 < entries.len() {
            "    },\n"
        } else {
            "    }\n"
        });
    }
    if !entries.is_empty() {
        out.push_str("  ");
    }
    out.push_str("]\n}\n");
    out
}
pub fn dispatch_pure(operation: &str, input: &Value) -> Value {
    match operation.trim_start_matches("watch_") {
        "plan" => watch_plan(&input["detail"], &input["settings"], &input["memory"]),
        "key" => json!(watch_fix_key(&input["detail"], text(&input["cause"]))),
        "prompt" => json!(watch_fix_prompt(
            &input["detail"],
            text(&input["cause"]),
            text(&input["instructions"])
        )),
        "mergeArgs" => watch_merge_args(&input["number"], text(&input["method"]), text(&input["headSha"])),
        "readDocument" => read_document(text(&input["raw"])),
        "serialize" => json!(serialize(
            input["entries"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]),
            text(&input["savedAt"])
        )),
        _ => Value::Null,
    }
}

#[cfg(feature = "probe-cli")]
mod probe {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/git/fn6a-pr-watch-probe.rs"
    ));
}
#[cfg(feature = "probe-cli")]
pub fn run_fixture(input: &Value) -> Value {
    probe::run_fixture(input)
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/git/fn6a-pr-watch-unit.rs"
    ));
}

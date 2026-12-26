//! `codevalancheAgentCodexSubagents.ts`: Codex subagents, read once.
use super::js::{self, read_string};
use super::text::normalize_key;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

const SUBAGENTS: usize = 64;
const TASK_CHARS: usize = 4_000;
const RESULT_CHARS: usize = 4_000;

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct Subagent {
    pub thread_id: String,
    pub name: Option<String>,
    pub path: Option<String>,
    pub task: Option<String>,
    pub model: Option<String>,
    pub status: &'static str,
    pub result: Option<String>,
    pub first_seen_at_ms: Option<f64>,
    pub updated_at_ms: Option<f64>,
    pub ended_at_ms: Option<f64>,
    /// How many tasks it was given after its first: `task`, `status` and `result` are the latest one's.
    pub later_tasks: u32,
    /// A plain message reached it: what follows is not a new task.
    messaged: bool,
}

pub(crate) fn is_subagent_item_type(kind: &Value) -> bool {
    let key = normalize_key(kind.as_str().unwrap_or(""));
    key == "subagentactivity" || key == "collabagenttoolcall"
}

#[derive(Default)]
pub(crate) struct Fold {
    order: Vec<String>,
    subagents: HashMap<String, Subagent>,
    spawn_tasks: HashMap<String, (Option<String>, Option<String>)>,
    /// (call, thread) whose task began: a call arrives as started and again as completed.
    begun: HashSet<(String, String)>,
}
fn get<'a>(m: &'a Map<String, Value>, key: &str) -> &'a Value {
    m.get(key).unwrap_or(&Value::Null)
}
fn push_changed(changed: &mut Vec<String>, id: &str) {
    if !changed.iter().any(|c| c == id) {
        changed.push(id.to_string())
    }
}
fn bound_text(text: &str, limit: usize) -> String {
    js::bound_ellipsis(text, limit)
}
fn segments(path: Option<&str>) -> Vec<String> {
    path.unwrap_or("")
        .split('/')
        .map(|s| js::trim(s).to_string())
        .filter(|s| !s.is_empty())
        .collect()
}
/// `readAgentPathName`.
pub(crate) fn agent_path_name(path: Option<&str>) -> Option<String> {
    segments(path).pop()
}
fn collab_status(v: &Value) -> Option<&'static str> {
    match normalize_key(&read_string(v)).as_str() {
        "pendinginit" | "running" => Some("running"),
        "completed" => Some("done"),
        "errored" => Some("failed"),
        "interrupted" | "shutdown" => Some("stopped"),
        _ => None,
    }
}
impl Fold {
    fn ensure(&mut self, id: &str, at: Option<f64>, changed: &mut Vec<String>) -> bool {
        if self.subagents.contains_key(id) {
            return true;
        }
        if self.subagents.len() >= SUBAGENTS {
            return false;
        }
        self.subagents.insert(
            id.to_string(),
            Subagent {
                thread_id: id.to_string(),
                name: None,
                path: None,
                task: None,
                model: None,
                status: "running",
                result: None,
                first_seen_at_ms: at,
                updated_at_ms: at,
                ended_at_ms: None,
                later_tasks: 0,
                messaged: false,
            },
        );
        self.order.push(id.to_string());
        push_changed(changed, id);
        true
    }
    fn set_status(&mut self, id: &str, status: &'static str, at: Option<f64>, changed: &mut Vec<String>) {
        let s = self.subagents.get_mut(id).unwrap();
        if s.status == status {
            return;
        }
        s.status = status;
        s.ended_at_ms = if status == "running" { None } else { at.or(s.ended_at_ms) };
        push_changed(changed, id);
    }
    /// A new task for an agent: what an earlier one returned is not this one's result.
    fn begin_task(&mut self, id: &str, call: &str, task: Option<String>, at: Option<f64>, changed: &mut Vec<String>) {
        let again = !call.is_empty() && !self.begun.insert((call.to_string(), id.to_string()));
        let Some(s) = self.subagents.get_mut(id) else { return };
        if again {
            if s.task.is_none() && task.is_some() {
                s.task = task;
                push_changed(changed, id);
            }
            return;
        }
        s.task = task;
        s.result = None;
        s.later_tasks += 1;
        s.messaged = false;
        push_changed(changed, id);
        self.set_status(id, "running", at, changed);
    }
    fn activity(&mut self, item: &Map<String, Value>, at: Option<f64>, changed: &mut Vec<String>) {
        let thread = read_string(get(item, "agentThreadId"));
        let path = read_string(get(item, "agentPath"));
        let path = (!path.is_empty()).then_some(path);
        let root = {
            let s = segments(path.as_deref());
            s.len() == 1 && s[0] == "root"
        };
        if thread.is_empty() || root {
            return;
        }
        if !self.ensure(&thread, at, changed) {
            return;
        }
        if let Some(path) = &path {
            let s = self.subagents.get_mut(&thread).unwrap();
            if s.path.as_ref() != Some(path) {
                s.path = Some(path.clone());
                s.name = agent_path_name(Some(path));
                push_changed(changed, &thread);
            }
        }
        let model = read_string(get(item, "model"));
        let Some(s) = self.subagents.get_mut(&thread) else { return };
        if !model.is_empty() && s.model.as_ref() != Some(&model) {
            s.model = Some(model);
            push_changed(changed, &thread);
        }
        let kind = normalize_key(&read_string(get(item, "kind")));
        // Engaged again after it ended: the new request is not named here, and the old report is not its answer.
        if kind == "interacted" && self.subagents.get(&thread).is_some_and(|s| s.status != "running" && !s.messaged) {
            self.begin_task(&thread, &read_string(get(item, "id")), None, at, changed);
        }
        let status = match kind.as_str() {
            "started" | "interacted" => Some("running"),
            "completed" => Some("done"),
            "interrupted" => Some("stopped"),
            _ => None,
        };
        if let Some(status) = status {
            self.set_status(&thread, status, at, changed);
        }
    }
    fn collab(&mut self, item: &Map<String, Value>, at: Option<f64>, changed: &mut Vec<String>) {
        let tool = normalize_key(&read_string(get(item, "tool")));
        let item_id = read_string(get(item, "id"));
        let receivers: Vec<String> = match get(item, "receiverThreadIds").as_array() {
            Some(a) => {
                let mut out: Vec<String> = vec![];
                for v in a.iter().map(read_string).filter(|s| !s.is_empty()) {
                    if !out.contains(&v) {
                        out.push(v)
                    }
                }
                out
            }
            None => vec![],
        };
        let gives_task = tool == "sendinput" || tool == "followuptask";
        if tool == "spawnagent" {
            let pending = if item_id.is_empty() { None } else { self.spawn_tasks.get(&item_id).cloned() };
            let bounded = bound_text(&read_string(get(item, "prompt")), TASK_CHARS);
            let task = if !bounded.is_empty() {
                Some(bounded)
            } else {
                pending.as_ref().and_then(|p| p.0.clone()).filter(|t| !t.is_empty())
            };
            let model = read_string(get(item, "model"));
            let model = if !model.is_empty() {
                Some(model)
            } else {
                pending.as_ref().and_then(|p| p.1.clone()).filter(|m| !m.is_empty())
            };
            if receivers.is_empty() {
                if !item_id.is_empty() {
                    self.spawn_tasks.insert(item_id, (task, model));
                }
            } else {
                if !item_id.is_empty() {
                    self.spawn_tasks.remove(&item_id);
                }
                for thread in &receivers {
                    if !self.ensure(thread, at, changed) {
                        continue;
                    }
                    let s = self.subagents.get_mut(thread).unwrap();
                    if let Some(task) = &task {
                        if s.task.as_ref() != Some(task) {
                            s.task = Some(task.clone());
                            push_changed(changed, thread);
                        }
                    }
                    let s = self.subagents.get_mut(thread).unwrap();
                    if let Some(model) = &model {
                        if s.model.as_ref() != Some(model) {
                            s.model = Some(model.clone());
                            push_changed(changed, thread);
                        }
                    }
                }
            }
        } else if gives_task {
            let task = Some(bound_text(&read_string(get(item, "prompt")), TASK_CHARS)).filter(|t| !t.is_empty());
            for thread in &receivers {
                if self.ensure(thread, at, changed) {
                    self.begin_task(thread, &item_id, task.clone(), at, changed);
                }
            }
        } else if tool == "sendmessage" || tool == "resumeagent" {
            for thread in &receivers {
                if self.ensure(thread, at, changed) {
                    if let Some(s) = self.subagents.get_mut(thread) {
                        s.messaged |= tool == "sendmessage";
                    }
                    self.set_status(thread, "running", at, changed);
                }
            }
        } else if tool == "interruptagent" || tool == "closeagent" {
            for thread in &receivers {
                if self.subagents.get(thread).is_some_and(|s| s.status == "running") {
                    self.set_status(thread, "stopped", at, changed);
                }
            }
        }
        let Some(states) = get(item, "agentsStates").as_object() else {
            return;
        };
        for (raw, value) in js::entries(states) {
            let thread = js::trim(raw).to_string();
            let Some(value) = value.as_object() else {
                continue;
            };
            if thread.is_empty() {
                continue;
            }
            let Some(status) = collab_status(get(value, "status")) else {
                continue;
            };
            // The call that hands a task over does not wait for it: an end it reports is the previous task's.
            if gives_task && status != "running" && receivers.contains(&thread) {
                continue;
            }
            if !self.ensure(&thread, at, changed) {
                continue;
            }
            self.set_status(&thread, status, at, changed);
            let message = bound_text(&read_string(get(value, "message")), RESULT_CHARS);
            let s = self.subagents.get_mut(&thread).unwrap();
            if !message.is_empty() && (status == "done" || status == "failed") && s.result.as_ref() != Some(&message) {
                s.result = Some(message);
                push_changed(changed, &thread);
            }
        }
    }
    /// One Codex item; the threads whose subagent changed.
    pub(crate) fn accept(&mut self, item: &Map<String, Value>, at: Option<f64>) -> Vec<String> {
        let kind = normalize_key(&read_string(get(item, "type")));
        let mut changed = vec![];
        if kind == "subagentactivity" {
            self.activity(item, at, &mut changed)
        } else if kind == "collabagenttoolcall" {
            self.collab(item, at, &mut changed)
        }
        for id in &changed {
            if let Some(s) = self.subagents.get_mut(id) {
                s.updated_at_ms = at.or(s.updated_at_ms);
            }
        }
        changed
    }
    pub(crate) fn get(&self, id: &str) -> Option<Subagent> {
        self.subagents.get(id).cloned()
    }
    #[allow(dead_code)]
    pub(crate) fn list(&self) -> Vec<Subagent> {
        self.order.iter().filter_map(|id| self.subagents.get(id).cloned()).collect()
    }
}

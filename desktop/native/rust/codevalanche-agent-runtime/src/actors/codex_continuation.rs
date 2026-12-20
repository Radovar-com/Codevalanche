//! L5h: `codexCliLocalContinuation.ts`. A managed local model that ends a turn
//! with its own native plan unfinished is asked to carry on in the same
//! session. The evidence is native and positive (a plan with work left, a
//! commentary message, a completed turn that neither erred nor refused); the
//! words of a message are never read for meaning.
use codevalanche_projects::fs::json_stringify;
use serde_json::{Map, Value};
use std::collections::BTreeSet;

/// `CODEX_LOCAL_CONTINUATION_INPUT`.
pub const CONTINUATION_INPUT: &str = "Continue the unfinished authorized task in the current native session. Check the existing plan and results, perform its next concrete action, and update the plan after verified progress. Do not repeat an uncertain effect. Stop for a user Stop, refusal, permission decision, missing context or required clarification; answer directly when the task is complete.";

/// JS `record`: an object or an array (`typeof` is "object", not null).
fn record(value: &Value) -> Option<&Value> {
    (value.is_object() || value.is_array()).then_some(value)
}
/// JS truthiness of a parsed JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn trimmed_nonempty(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !codevalanche_ai_connections::trim_ecma(s).is_empty())
}
/// JS `String(value)` for a parsed JSON value.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => json_stringify(other, false),
    }
}
/// `undefined` reads as null here: a missing field and an explicit null never differ.
fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&Value::Null)
}

/// The value with every object's keys in UTF-16 code unit order (Array.sort).
fn sorted(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let mut out = Map::new();
            for key in keys {
                out.insert(key.clone(), sorted(&map[key]));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// `completedWork`: what a completed item did, or nothing. Two items that did
/// the same thing are one piece of work.
fn completed_work(item: &Value) -> Option<String> {
    let item = record(item)?;
    if item["status"] != "completed" {
        return None;
    }
    let result = record(field(item, "result"));
    let kind = &item["type"];
    let evidence: Value = if kind == "fileChange" {
        field(item, "changes").clone()
    } else if kind == "commandExecution" && item["exitCode"] == 0 {
        Value::Array(vec![field(item, "command").clone(), field(item, "cwd").clone(), field(item, "aggregatedOutput").clone()])
    } else if kind == "dynamicToolCall" && item["success"] == true {
        Value::Array(["namespace", "tool", "arguments", "contentItems"].map(|k| field(item, k).clone()).to_vec())
    } else if kind == "mcpToolCall" && result.is_some() && !truthy(field(item, "error")) && result.is_some_and(|r| r["isError"] != true) {
        Value::Array(vec![field(item, "server").clone(), field(item, "tool").clone(), field(item, "arguments").clone(), result.cloned().unwrap_or(Value::Null)])
    } else {
        return None;
    };
    if evidence.is_null() {
        return None;
    }
    Some(json_stringify(&Value::Array(vec![kind.clone(), sorted(&evidence)]), false))
}

fn event_turn(value: &Value) -> Option<String> {
    let direct = field(value, "turnId");
    let id = if direct.is_null() { record(field(value, "turn")).map_or(&Value::Null, |turn| field(turn, "id")) } else { direct };
    id.as_str().filter(|s| !codevalanche_ai_connections::trim_ecma(s).is_empty()).map(str::to_owned)
}

/// `createCodexLocalContinuation`.
#[derive(Default)]
pub struct Continuation {
    active_turn: Option<String>,
    plan_turn: Option<String>,
    unfinished: bool,
    commentary: bool,
    blocked: bool,
    resumed: bool,
    progressed: bool,
    retired: BTreeSet<String>,
    completed_steps: BTreeSet<String>,
    completed_tools: BTreeSet<String>,
}
impl Continuation {
    fn eligible(&self, turn: &Value, current: Option<&str>) -> bool {
        let id = turn["id"].as_str();
        !self.blocked
            && !truthy(field(turn, "error"))
            && !truthy(field(turn, "refusal"))
            && turn["status"] == "completed"
            && id.is_some_and(|id| {
                !self.retired.contains(id) && Some(id) == current && Some(id) == self.active_turn.as_deref() && Some(id) == self.plan_turn.as_deref() && self.unfinished && self.commentary
            })
    }
    /// Events of a turn that was continued are no longer the run's.
    pub fn retired(&self, params: &Value) -> bool {
        record(params).is_some_and(|value| event_turn(value).is_some_and(|turn| self.retired.contains(&turn)))
    }
    pub fn observe(&mut self, method: &str, params: &Value, root_thread: &str) {
        let Some(value) = record(params) else { return };
        if root_thread.is_empty() {
            return;
        }
        let direct = field(value, "threadId");
        let thread = if direct.is_null() { record(field(value, "thread")).map_or(&Value::Null, |t| field(t, "id")) } else { direct };
        if thread.as_str() != Some(root_thread) {
            return;
        }
        let turn = event_turn(value);
        if turn.as_ref().is_some_and(|turn| self.retired.contains(turn)) {
            return;
        }
        if let (true, Some(turn)) = (method == "turn/started", turn.as_ref()) {
            let continuing = self.active_turn.as_ref().is_some_and(|active| self.retired.contains(active));
            if !continuing {
                self.plan_turn = None;
                self.unfinished = false;
                self.completed_steps.clear();
                self.completed_tools.clear();
                self.resumed = false;
            } else if self.plan_turn.is_some() {
                self.plan_turn = Some(turn.clone());
            }
            self.active_turn = Some(turn.clone());
            self.commentary = false;
            self.blocked = false;
            self.progressed = false;
        }
        let Some(turn) = turn else { return };
        if self.active_turn.as_ref() != Some(&turn) {
            return;
        }
        if method == "error" {
            self.blocked = true;
        }
        if method == "turn/plan/updated" {
            if let Some(steps) = field(value, "plan").as_array() {
                let steps: Vec<Option<&Value>> = steps.iter().map(record).collect();
                let valid = !steps.is_empty()
                    && steps.iter().all(|step| {
                        step.is_some_and(|step| trimmed_nonempty(field(step, "step")) && ["pending", "in_progress", "inProgress", "completed"].contains(&js_string(field(step, "status")).as_str()))
                    });
                if valid {
                    self.plan_turn = Some(turn.clone());
                    self.unfinished = steps.iter().any(|step| step.is_none_or(|s| s["status"] != "completed"));
                    for step in steps.iter().flatten() {
                        if step["status"] == "completed" && self.completed_steps.insert(js_string(&step["step"])) {
                            self.progressed = true;
                        }
                    }
                } else {
                    self.plan_turn = None;
                    self.unfinished = false;
                }
            }
        }
        if method == "item/completed" {
            let item = record(field(value, "item"));
            if let Some(work) = item.and_then(completed_work) {
                if self.completed_tools.insert(work) {
                    self.progressed = true;
                }
            }
            if let Some(item) = item {
                if item["type"] == "agentMessage" {
                    // Local CLI messages can have phase=null. The native unfinished plan
                    // supplies the task evidence; text is never classified by language.
                    let phase = field(item, "phase");
                    self.commentary = phase == "commentary" || (phase.is_null() && trimmed_nonempty(field(item, "text")));
                    if phase == "final_answer" || truthy(field(item, "refusal")) {
                        self.blocked = true;
                    }
                }
            }
            let status = item.map_or_else(|| "undefined".to_owned(), |i| if i.get("status").is_none() { "undefined".into() } else { js_string(&i["status"]) });
            if item.is_some_and(|i| i["type"] == "refusal" || i["success"] == false) || ["declined", "failed", "inProgress"].contains(&status.as_str()) {
                self.blocked = true;
            }
        }
    }
    /// Take the continuation if the evidence holds: one request, once per piece of progress.
    pub fn take(&mut self, turn: &Value, current: Option<&str>, interrupted: bool) -> bool {
        if (self.resumed && !self.progressed) || interrupted || !self.eligible(turn, current) {
            return false;
        }
        self.resumed = true;
        self.retired.insert(js_string(&turn["id"]));
        true
    }
    /// The model was asked to continue and made no progress: it is not going to.
    pub fn stalled(&self, turn: &Value, current: Option<&str>) -> bool {
        self.resumed && !self.progressed && self.eligible(turn, current)
    }
}

use super::*;
#[path = "text_head.rs"]
mod text_head;
include!("activity_wire_constants.generated.rs");

/// Plan in chat 1.2 (Maintainer, 7 Dec 2026): Claude Code's incremental task tools.
/// `TaskCreate` adds one task (its id arrives with the tool result),
/// `TaskUpdate` changes one by id, `TaskList` reports them all. The adapter
/// keeps the current list so every change publishes the whole plan, as
/// `TodoWrite` does.
#[derive(Default)]
pub(crate) struct TaskPlan {
    tasks: Vec<Task>,
    /// `TaskCreate` calls waiting for the id their result assigns.
    pending: Vec<(String, usize)>,
    seen: BTreeSet<String>,
}
struct Task {
    id: String,
    subject: String,
    active: Option<String>,
    state: &'static str,
}
const TASK_TOOLS: [&str; 4] = ["taskcreate", "taskupdate", "tasklist", "taskget"];
fn task_state(status: &str) -> Option<&'static str> {
    match status.trim() {
        "completed" => Some("done"),
        "in_progress" => Some("in_progress"),
        "pending" => Some("pending"),
        _ => None,
    }
}
fn task_id_of(v: &Value) -> Option<String> {
    ["taskId", "task_id", "id"].iter().find_map(|k| match &v[*k] {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    })
}
impl TaskPlan {
    fn steps(&self) -> Vec<Value> {
        self.tasks
            .iter()
            .take(AGENT_PLAN_MAX_STEPS)
            .map(|t| {
                let title = if t.state == "in_progress" { t.active.clone().unwrap_or_else(|| t.subject.clone()) } else { t.subject.clone() };
                json!({"id":format!("task_{}",t.id),"title":title,"state":t.state})
            })
            .collect()
    }
    /// Whether the assistant's tool calls changed the list.
    fn observe_calls(&mut self, content: &[Value]) -> bool {
        let mut changed = false;
        for block in content {
            if block["type"] != "tool_use" {
                continue;
            }
            let name = text(&block["name"]).trim().to_lowercase();
            if name != "taskcreate" && name != "taskupdate" {
                continue;
            }
            let Some(call) = bounded(&block["id"], 200) else { continue };
            if !self.seen.insert(call.clone()) {
                continue;
            }
            let input = &block["input"];
            if name == "taskcreate" {
                let Some(subject) = bounded(&input["subject"], AGENT_PLAN_STEP_TITLE_UTF16) else { continue };
                // Claude Code numbers a list's tasks 1, 2, 3...; the result's id wins.
                let id = (self.tasks.len() + 1).to_string();
                let id = if self.tasks.iter().any(|t| t.id == id) { format!("pending_{call}") } else { id };
                self.tasks.push(Task { id, subject, active: bounded(&input["activeForm"], AGENT_PLAN_STEP_TITLE_UTF16).or_else(|| bounded(&input["active_form"], AGENT_PLAN_STEP_TITLE_UTF16)), state: "pending" });
                self.pending.push((call, self.tasks.len() - 1));
                changed = true;
            } else {
                let Some(id) = task_id_of(input) else { continue };
                let Some(at) = self.tasks.iter().position(|t| t.id == id) else { continue };
                if text(&input["status"]).trim() == "deleted" {
                    self.tasks.remove(at);
                    for (_, index) in self.pending.iter_mut() {
                        if *index > at { *index -= 1 }
                    }
                    self.pending.retain(|(_, index)| *index != at);
                    changed = true;
                    continue;
                }
                let task = &mut self.tasks[at];
                if let Some(state) = task_state(text(&input["status"])) {
                    task.state = state;
                }
                if let Some(subject) = bounded(&input["subject"], AGENT_PLAN_STEP_TITLE_UTF16) {
                    task.subject = subject;
                }
                if let Some(active) = bounded(&input["activeForm"], AGENT_PLAN_STEP_TITLE_UTF16).or_else(|| bounded(&input["active_form"], AGENT_PLAN_STEP_TITLE_UTF16)) {
                    task.active = Some(active);
                }
                changed = true;
            }
        }
        changed
    }
    /// Whether a tool result (`TaskCreate`'s id, `TaskList`'s snapshot) changed the list.
    fn observe_results(&mut self, e: &Value) -> bool {
        let Some(content) = e["message"]["content"].as_array() else { return false };
        let mut changed = false;
        for block in content {
            if block["type"] != "tool_result" {
                continue;
            }
            let call = text(&block["tool_use_id"]);
            if let Some(at) = self.pending.iter().position(|(id, _)| id == call) {
                let (_, index) = self.pending.remove(at);
                let id = task_id_of(&e["tool_use_result"]["task"]).or_else(|| {
                    let body = if block["content"].is_string() {
                        text(&block["content"]).to_owned()
                    } else {
                        block["content"].as_array().map(|a| a.iter().map(|b| text(&b["text"])).collect::<Vec<_>>().join("\n")).unwrap_or_default()
                    };
                    let digits: String = body.split('#').nth(1)?.chars().take_while(char::is_ascii_digit).collect();
                    (!digits.is_empty()).then_some(digits)
                });
                if block["is_error"] == true {
                    if index < self.tasks.len() {
                        self.tasks.remove(index);
                        for (_, i) in self.pending.iter_mut() {
                            if *i > index { *i -= 1 }
                        }
                        changed = true;
                    }
                } else if let Some(id) = id {
                    if let Some(task) = self.tasks.get_mut(index) {
                        if task.id != id {
                            task.id = id;
                            changed = true;
                        }
                    }
                }
                continue;
            }
            // `TaskList`: the CLI's own snapshot replaces what was pieced together.
            if let Some(listed) = e["tool_use_result"]["tasks"].as_array() {
                if content.iter().filter(|b| b["type"] == "tool_result").count() != 1 {
                    continue;
                }
                let mut tasks = Vec::new();
                for row in listed.iter().take(AGENT_PLAN_MAX_STEPS) {
                    let (Some(id), Some(subject)) = (task_id_of(row), bounded(&row["subject"], AGENT_PLAN_STEP_TITLE_UTF16)) else { continue };
                    let active = self.tasks.iter().find(|t| t.id == id).and_then(|t| t.active.clone());
                    tasks.push(Task { id, subject, active, state: task_state(text(&row["status"])).unwrap_or("pending") });
                }
                self.tasks = tasks;
                self.pending.clear();
                changed = true;
            }
        }
        changed
    }
}
impl Collector {
    fn publish_task_plan(&mut self) {
        let steps = self.task_plan.steps();
        self.plan["currentStepId"] = steps.iter().find(|s| s["state"] == "in_progress").map(|s| s["id"].clone()).unwrap_or(Value::Null);
        self.plan["steps"] = json!(steps);
        self.emit_plan()
    }
}
impl Collector {
    fn iso(&self) -> String {
        chrono::DateTime::from_timestamp_millis((self.clock)() as i64)
            .unwrap_or_default()
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string()
    }
    pub(super) fn emit_plan(&mut self) {
        if self.plan == self.last_plan {
            return;
        }
        self.last_plan = self.plan.clone();
        let mut plan = self.plan.clone();
        plan["format"] = json!("codevalanche.agent_plan.v1");
        plan["source"] = json!("claude_cli");
        plan["planId"] = json!("claude_todo_plan");
        plan["updatedAt"] = json!(self.iso());
        self.stdout(plan)
    }
    pub(super) fn observe_tools(&mut self, content: &[Value]) {
        self.observe_questions(content);
        if self.task_plan.observe_calls(content) {
            self.publish_task_plan()
        }
        for block in content {
            if block["type"] != "tool_use" || block["name"] != "TodoWrite" {
                continue;
            }
            let Some(todos) = block["input"]["todos"].as_array() else {
                break;
            };
            let mut steps = Vec::new();
            let mut valid = true;
            for (i, row) in todos.iter().take(AGENT_PLAN_MAX_STEPS).enumerate() {
                let title = bounded(&row["content"], AGENT_PLAN_STEP_TITLE_UTF16);
                if title.is_none() {
                    valid = false;
                    break;
                }
                let state = match text(&row["status"]).trim() {
                    "completed" => "done",
                    "in_progress" => "in_progress",
                    _ => "pending",
                };
                let title = if state == "in_progress" {
                    bounded(&row["activeForm"], AGENT_PLAN_STEP_TITLE_UTF16).or(title)
                } else {
                    title
                };
                steps.push(json!({"id":format!("step_{}",i+1),"title":title,"state":state}));
            }
            if valid {
                self.plan["currentStepId"] = steps
                    .iter()
                    .find(|s| s["state"] == "in_progress")
                    .map(|s| s["id"].clone())
                    .unwrap_or(Value::Null);
                self.plan["steps"] = json!(steps);
                self.emit_plan()
            }
            break;
        }
        for block in content {
            if block["type"] != "tool_use" {
                continue;
            }
            let name = text(&block["name"]).trim();
            let lower = name.to_lowercase();
            if name.is_empty()
                || ["todowrite", "task", "agent", "askuserquestion"].contains(&lower.as_str())
                || TASK_TOOLS.contains(&lower.as_str())
            {
                continue;
            }
            let Some(id) = bounded(&block["id"], 200) else {
                continue;
            };
            let kind = match lower.as_str() {
                "read" => "read",
                "edit" | "notebookedit" => "edit",
                "write" => "write",
                "bash" => "run",
                "bashoutput" => "check",
                "killshell" => "stop",
                "grep" | "glob" => "search",
                "webfetch" => "fetch",
                "websearch" => "web_search",
                _ => "tool",
            };
            let mut activity = json!({"kind":kind});
            if kind == "tool" {
                activity["toolName"] = json!(text_head::units(name, AGENT_PLAN_ACTIVITY_TOOL_NAME_UTF16))
            }
            if let Some(target) = target(&block["input"]) {
                activity["target"] = json!(target)
            }
            self.active_tool = Some(id);
            self.plan["activity"] = activity;
            self.emit_plan();
            break;
        }
    }
    pub(super) fn observe_tool_results(&mut self, e: &Value) {
        if self.task_plan.observe_results(e) {
            self.publish_task_plan()
        }
        if let Some(content) = e["message"]["content"].as_array() {
            for block in content {
                if block["type"] == "tool_result"
                    && self
                        .active_tool
                        .as_ref()
                        .is_some_and(|id| block["tool_use_id"] == id.as_str())
                {
                    self.plan["activity"] = Value::Null;
                    self.emit_plan();
                    break;
                }
            }
        }
    }
    fn emit_child(&mut self, mut child: Value, status: &str) {
        child["format"] = json!("codevalanche.child_activity.v1");
        child["source"] = json!("claude_cli");
        child["status"] = json!(status);
        child["updatedAt"] = json!(self.iso());
        self.stdout(child)
    }
    pub(super) fn observe_native(&mut self, e: &Value, parent: Option<&str>) {
        if e["type"] == "system" && e["subtype"] == "task_notification" {
            let Some(id) = bounded(&e["tool_use_id"], 200) else {
                return;
            };
            let status = match text(&e["status"]) {
                "stopped" => "stopped",
                "failed" => "failed",
                "completed" => "finished",
                _ => return,
            };
            let live = self.children.get(&id).cloned();
            let settled = self.settled_children.get(&id).cloned();
            if let Some(mut child) = live {
                if status == "stopped" || self.background_children.contains(&id) {
                    child.as_object_mut().unwrap().remove("detail");
                    self.emit_child(child.clone(), status);
                    child["status"] = json!(status);
                    self.settled_children.insert(id.clone(), child);
                    self.children.remove(&id);
                    self.background_children.remove(&id);
                }
            } else if let Some(mut child) = settled {
                if status == "stopped" && child["status"] != "stopped" {
                    self.emit_child(child.clone(), status);
                    child["status"] = json!(status);
                    self.settled_children.insert(id, child);
                }
            }
            return;
        }
        let Some(content) = e["message"]["content"].as_array() else {
            return;
        };
        if e["type"] == "assistant" {
            for block in content {
                if block["type"] != "tool_use" {
                    continue;
                }
                let name = text(&block["name"]).trim().to_lowercase();
                if name != "task" && name != "agent" {
                    continue;
                }
                let Some(id) = bounded(&block["id"], 200) else {
                    continue;
                };
                let child = json!({"childId":id,"parentChildId":parent,"label":bounded(&block["input"]["description"],160).unwrap_or_else(||format!("{} subagent",if name=="task"{"Task"}else{"Agent"})),"role":bounded(&block["input"]["subagent_type"],80),"startedAt":self.iso()});
                self.children.insert(id, child.clone());
                if block["input"]["run_in_background"] == true {
                    self.background_children
                        .insert(text(&child["childId"]).into());
                }
                self.emit_child(child, "working")
            }
            if let Some(parent) = parent {
                if let Some(detail) = content.iter().find_map(|b| {
                    if b["type"] == "text" {
                        redaction::provider(text(&b["text"]))
                            .trim()
                            .lines()
                            .next()
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| text_head::units(s.trim(), CHILD_ACTIVITY_DETAIL_UTF16).to_owned())
                    } else {
                        None
                    }
                }) {
                    if let Some(child) = self.children.get_mut(parent) {
                        if child["detail"] != detail {
                            child["detail"] = json!(detail);
                            let child = child.clone();
                            self.emit_child(child, "working")
                        }
                    }
                }
            }
        } else if e["type"] == "user" {
            for block in content {
                if block["type"] != "tool_result" {
                    continue;
                }
                let id = text(&block["tool_use_id"]);
                if let Some(mut child) = self.children.remove(id) {
                    if child["parentChildId"] != json!(parent) {
                        self.children.insert(id.into(), child);
                        continue;
                    }
                    let count = content
                        .iter()
                        .filter(|b| b["type"] == "tool_result")
                        .count();
                    if block["is_error"] != true
                        && (self.background_children.contains(id)
                            || (count == 1 && e["tool_use_result"]["status"] == "async_launched"))
                    {
                        self.background_children.insert(id.into());
                        self.children.insert(id.into(), child);
                        continue;
                    }
                    child.as_object_mut().unwrap().remove("detail");
                    let preview = if block["content"].is_string() {
                        text(&block["content"]).to_owned()
                    } else {
                        block["content"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter(|b| b["type"] == "text")
                                    .map(|b| text(&b["text"]))
                                    .collect::<Vec<_>>()
                                    .join("\n")
                            })
                            .unwrap_or_default()
                    };
                    // Masked before it is cut: a key cut at the end has no shape left.
                    let preview = redaction::provider(&preview);
                    if !preview.trim().is_empty() {
                        child["resultPreview"] =
                            json!(text_head::units(preview.trim(), CHILD_ACTIVITY_RESULT_PREVIEW_UTF16))
                    }
                    self.emit_child(
                        child.clone(),
                        if block["is_error"] == true {
                            "failed"
                        } else {
                            "finished"
                        },
                    );
                    self.background_children.remove(id);
                    child["status"] = json!(if block["is_error"] == true {
                        "failed"
                    } else {
                        "finished"
                    });
                    self.settled_children.insert(id.into(), child);
                }
            }
        }
    }
    pub(super) fn end_children(&mut self, failed: bool) {
        let children = std::mem::take(&mut self.children);
        for (_, mut child) in children {
            child["resultPreview"]=json!(format!("The parent run {} before this subagent reported a result. Its outcome is not confirmed: it may have been interrupted mid-work.",if failed{"failed"}else{"ended"}));
            self.emit_child(child, "failed")
        }
    }
    fn observe_questions(&mut self, content: &[Value]) {
        for block in content {
            if block["type"] != "tool_use" || block["name"] != "AskUserQuestion" {
                continue;
            }
            let Some(id) = bounded(&block["id"], 160) else {
                continue;
            };
            let Some(raw) = block["input"]["questions"]
                .as_array()
                .filter(|a| !a.is_empty() && a.len() <= 4)
            else {
                continue;
            };
            let mut questions = Vec::new();
            let mut valid = true;
            for (i, q) in raw.iter().enumerate() {
                let Some(prompt) = bounded(&q["question"], 4000) else {
                    valid = false;
                    break;
                };
                let options = q["options"].as_array().cloned().unwrap_or_default();
                if options.len() > 20 {
                    valid = false;
                    break;
                }
                let mut normalized = Vec::new();
                for (j, option) in options.iter().enumerate() {
                    let Some(label) = bounded(&option["label"], 500) else {
                        valid = false;
                        break;
                    };
                    let mut out = json!({"id":format!("option_{}",j+1),"label":label});
                    if let Some(description) = bounded(&option["description"], 2000) {
                        out["description"] = json!(description)
                    }
                    normalized.push(out)
                }
                if !valid {
                    break;
                }
                let mut question = json!({"id":format!("question_{}",i+1),"prompt":prompt,"multiSelect":q["multiSelect"]==true,"allowOther":true,"options":normalized});
                if let Some(header) = bounded(&q["header"], 160) {
                    question["header"] = json!(header)
                }
                questions.push(question)
            }
            if !valid {
                continue;
            }
            let request = json!({"requestId":id,"questions":questions});
            if let Some(known) = self
                .question_requests
                .iter_mut()
                .find(|r| r["requestId"] == id)
            {
                *known = request
            } else {
                self.question_requests.push(request)
            }
            let mut prompts = serde_json::Map::new();
            for request in &self.question_requests {
                for question in request["questions"].as_array().into_iter().flatten() {
                    let prompt = text(&question["prompt"]);
                    prompts.shift_remove(prompt);
                    prompts.insert(prompt.into(), question.clone());
                }
            }
            let mut latest = prompts.into_values().rev().take(4).collect::<Vec<_>>();
            latest.reverse();
            for (i, q) in latest.iter_mut().enumerate() {
                q["id"] = json!(format!("question_{}", i + 1))
            }
            self.question = json!({"requestId":self.question_requests.last().map(|r|r["requestId"].clone()),"questions":latest});
        }
    }
}
fn bounded(v: &Value, max: usize) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= max)
        .map(str::to_owned)
}
fn target(v: &Value) -> Option<String> {
    ["file_path", "path", "command", "pattern"]
        .iter()
        .find_map(|k| {
            v[k].as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| text_head::units(s, AGENT_PLAN_ACTIVITY_TARGET_UTF16.min(160)).to_owned())
        })
}

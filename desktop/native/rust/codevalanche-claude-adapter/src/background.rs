use super::*;
fn task_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty()
            && s.encode_utf16().count() <= 200
            && *s == s.trim()
            && !s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    })
}
fn ended(value: &Value) -> bool {
    ["completed", "failed", "stopped", "killed"].contains(&text(value))
}
impl Collector {
    pub fn set_turn_result_policy(
        &mut self,
        policy: impl FnMut(&TurnResultState) -> TurnVerdict + 'static,
    ) {
        self.turn_result_policy = Some(Box::new(policy))
    }
    /// Every record of the turn so far, oldest first. `snapshot` copies them all:
    /// a caller that only follows the turn borrows them here instead.
    pub fn events(&self) -> &[Value] {
        &self.events
    }
    /// The one session this turn named, or none while it named two.
    pub fn session_id(&self) -> Option<&str> {
        self.session.as_deref().filter(|_| !self.session_conflict)
    }
    pub fn succeeded(&self) -> bool {
        // A bound alias can match two different concrete models. The private
        // receipt rejects that conflict even when the CLI reports success.
        self.terminal && self.success
            && (self.options.get("expectedIdentity").is_none() || self.model_failure.is_none())
    }
    pub fn background_hold_pending(&self) -> bool {
        self.background_hold_pending && !self.native_background.is_empty()
    }
    pub fn pending_background_tasks(&self) -> Vec<Value> {
        self.native_background
            .keys()
            .map(|id| json!({"id":id,"description":self.task_descriptions.get(id)}))
            .collect()
    }
    pub fn live_background_tasks(&self) -> Vec<Value> {
        let mut tasks=self.native_background.keys().map(|id|json!({"id":id,"description":self.task_descriptions.get(id),"taskType":self.task_types.get(id)})).collect::<Vec<_>>();
        tasks.extend(self.inherited_background.values().cloned());
        tasks
    }
    pub fn has_pending_subagent_tasks(&self) -> bool {
        self.native_background.keys().any(|id| {
            self.task_types
                .get(id)
                .is_some_and(|v| v == "local_agent" || v == "local_workflow")
        })
    }
    pub fn inherit_background_tasks(&mut self, tasks: &[Value]) {
        for task in tasks {
            if let Some(id) = task["id"].as_str() {
                self.inherited_background.insert(id.into(), task.clone());
            }
        }
    }
    pub fn release_background_hold(&mut self) -> Option<Value> {
        if !self.background_hold_pending
            || self.native_background.is_empty()
            || !self.success
            || self.terminal
            // A completed result can precede an already-written follow-up's
            // native replay. Keep its collector/identity until consumption or
            // the existing explicit missing-replay drain settles that input.
            || self.steer.background_release_waits_for_pickup()
        {
            return None;
        }
        self.background_hold_pending = false;
        let release = json!({"taskCount":self.native_background.len(),"tasks":self.pending_background_tasks()});
        self.background_release = release.clone();
        self.end_children(false);
        self.terminal = true;
        Some(release)
    }
    fn end_background_task(&mut self, id: &str) {
        self.inherited_background.remove(id);
        self.native_background.remove(id);
        self.task_descriptions.remove(id);
        self.task_types.remove(id);
        if self.foreground_watch["taskId"] == id {
            self.foreground_watch = Value::Null
        }
    }
    fn task_metadata(&mut self, id: &str, description: &Value, kind: &Value) {
        if let Some(s) = description
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.task_descriptions.insert(id.into(), json!(s));
        }
        if let Some(s) = kind.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            self.task_types.insert(id.into(), json!(s));
        }
    }
    pub(super) fn observe_system(&mut self, e: &Value) {
        match text(&e["subtype"]) {
            "background_tasks_changed" => {
                if let Some(tasks) = e["tasks"].as_array() {
                    let ids = tasks
                        .iter()
                        .map(|t| task_id(&t["task_id"]))
                        .collect::<Option<Vec<_>>>();
                    if let Some(ids) = ids {
                        self.native_background.clear();
                        self.inherited_background
                            .retain(|id, _| ids.contains(&id.as_str()));
                        for id in ids {
                            if !self.inherited_background.contains_key(id) {
                                self.native_background.insert(id.into(), Value::Null);
                            }
                        }
                        for task in tasks {
                            if let Some(id) = task_id(&task["task_id"]) {
                                self.task_metadata(id, &task["description"], &task["task_type"])
                            }
                        }
                    }
                }
            }
            "task_started" => {
                if let Some(id) = task_id(&e["task_id"]) {
                    self.task_metadata(id, &e["description"], &e["task_type"]);
                    if e["is_backgrounded"] == true {
                        self.native_background.insert(id.into(), Value::Null);
                    }
                    if e["is_backgrounded"] == false && e["task_type"] == "local_bash" {
                        self.foreground_watch = json!({"taskId":id,"description":e["description"].as_str().map(str::trim).filter(|s|!s.is_empty())})
                    }
                }
            }
            "task_updated" if e["patch"].is_object() => {
                if let Some(id) = task_id(&e["task_id"]) {
                    if ended(&e["patch"]["status"]) {
                        self.end_background_task(id)
                    } else if self.foreground_watch["taskId"] == id
                        && e["patch"]["is_backgrounded"] == true
                    {
                        self.foreground_watch = Value::Null
                    }
                }
            }
            "task_notification" if ended(&e["status"]) => {
                if let Some(id) = task_id(&e["task_id"]) {
                    self.end_background_task(id)
                }
            }
            "status" | "compact_boundary" => {
                let compacting = e["subtype"] == "status" && e["status"] == "compacting";
                if compacting || self.plan["activity"]["kind"] == "compact" {
                    self.plan["activity"] = if compacting {
                        json!({"kind":"compact"})
                    } else {
                        Value::Null
                    };
                    self.emit_plan()
                }
                if e["subtype"] == "compact_boundary" {
                    self.request = Value::Null;
                    self.request_context = None;
                    self.compacted = true;
                    if let Some(tokens) = positive(&e["compact_metadata"]["post_tokens"]) {
                        self.request_usage(&json!({"input_tokens":tokens}))
                    }
                }
            }
            _ => {}
        }
    }
    pub(super) fn admit_restricted(&mut self, e: &Value) -> bool {
        if self.restricted_tool_failure.is_some() {
            return false;
        }
        let ty = text(&e["type"]);
        let init = ty == "system" && e["subtype"] == "init";
        let invalid = init
            && (!e["tools"].as_array().is_some_and(Vec::is_empty)
                || !e["mcp_servers"].as_array().is_some_and(Vec::is_empty));
        let tool = e["message"]["content"]
            .as_array()
            .is_some_and(|a| a.iter().any(|b| b["type"] == "tool_use"))
            || (ty == "stream_event"
                && e["event"]["type"] == "content_block_start"
                && e["event"]["content_block"]["type"] == "tool_use")
            || ["tool_use", "permission_request", "approval_request"].contains(&ty)
            || ["permission_", "approval_", "hook_"]
                .iter()
                .any(|p| text(&e["subtype"]).starts_with(p));
        if invalid || tool {
            let failure = if invalid {
                "claude_cli_voice_tool_inventory_not_empty_or_missing"
            } else {
                "claude_cli_voice_tool_use_or_approval_attempt"
            };
            self.failure = Some(failure.into());
            self.failure_in_cli_words = false;
            self.restricted_tool_failure = Some(failure.into());
            return false;
        }
        true
    }
}

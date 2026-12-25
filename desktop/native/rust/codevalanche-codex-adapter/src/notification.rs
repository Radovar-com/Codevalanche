//! Deterministic notification state. Persistence, approval UI, attachment
//! acknowledgement and credential-specific telemetry are owned by the caller.
use crate::projection::normalize_item_type;
use crate::{classify_activity, read_context_window, read_plan, TurnUsage};
use codevalanche_agent_process::redaction::owner;
use serde_json::{json, Map, Value};
pub struct NotificationProjector {
    state: Value,
    actions: Vec<Value>,
    counts: Map<String, Value>,
    paths: Map<String, Value>,
    model: String,
    connection: String,
    known: Vec<String>,
    subagents: crate::SubagentForwarder,
    /// Each subagent thread's running turn (`subagentTurns`), for Stop and messages.
    subagent_turns: Vec<(String, String)>,
    local_engine: Value,
    startup_notices: Option<crate::StartupNoticeFilter>,
    /// The run's tokens across all its model requests (`state.usage`).
    usage: TurnUsage,
    /// Unknown initially so the first observed Stop remains observable.
    prefill_waiting: Option<bool>,
}
/// The activity shown while a command waits for the deletion guard.
const GUARD: &str = "guard";
impl NotificationProjector {
    pub fn new(model: &str, connection: &str) -> Self {
        Self {
            state: json!({"threadId":null,"turnId":null,"planSteps":[],"planCurrentStepId":null,"activePlanActivityItemId":null,"planActivity":null,"assistantMessage":"","attachmentAcknowledged":true,"usage":null,"contextWindow":null,"terminalSettled":false}),
            actions: Vec::new(),
            counts: Map::new(),
            paths: Map::new(),
            model: model.into(),
            connection: connection.into(),
            known: Vec::new(),
            subagents: crate::SubagentForwarder::default(),
            subagent_turns: Vec::new(),
            local_engine: Value::Null,
            startup_notices: None,
            usage: TurnUsage::default(),
            prefill_waiting: None,
        }
    }
    pub fn set_known_secrets(&mut self, known: Vec<String>) {
        self.known = known;
    }
    pub fn set_startup_notices(&mut self, filter: crate::StartupNoticeFilter) {
        self.startup_notices = Some(filter);
    }
    pub fn set_local_engine_context(&mut self, effective: Option<u64>, maximum: Option<u64>) {
        self.local_engine = json!({"effectiveWindowTokens":effective,"maxWindowTokens":maximum});
    }
    pub fn state(&self) -> &Value {
        &self.state
    }
    pub fn set_thread_id(&mut self, thread_id: &str) {
        self.state["threadId"] = json!(thread_id);
    }
    /// One of the run's own agents (`subagents.isAgent`).
    pub fn is_subagent(&self, thread_id: &str) -> bool {
        self.subagents.is_agent(thread_id)
    }
    /// The subagent thread's running turn (`subagents.turns`).
    pub fn subagent_turn(&self, thread_id: &str) -> Option<&str> {
        self.subagent_turns.iter().find(|(thread, _)| thread == thread_id).map(|(_, turn)| turn.as_str())
    }
    pub fn take_actions(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.actions)
    }
    /// Prefill is a state transition, not an output-delta event. Keep every
    /// protocol frame while emitting an unchanged control only once.
    fn prefill(&mut self, waiting: bool) {
        if self.prefill_waiting == Some(waiting) { return; }
        self.prefill_waiting = Some(waiting);
        self.actions.push(json!({"kind":if waiting { "prefill_started" } else { "prefill_stopped" }}));
    }
    fn plan(&mut self) {
        self.actions.push(json!({"kind":"plan","steps":self.state["planSteps"],"currentStepId":self.state["planCurrentStepId"],"activity":self.state["planActivity"]}));
    }
    fn remember_paths(&mut self, method: &str, value: &Value) {
        if !["item/started", "item/completed"].contains(&method)
            || normalize_item_type(value["item"]["type"].as_str().unwrap_or("")) != "filechange"
        {
            return;
        }
        let Some(id) = value["item"]["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        if method == "item/completed" {
            self.paths.shift_remove(id);
            return;
        }
        let paths: Vec<_> = value["item"]["changes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| c["path"].as_str().map(str::trim).filter(|s| !s.is_empty()))
            .collect();
        if !paths.is_empty() {
            self.paths.insert(id.into(), json!(paths));
        }
    }
    /// The deletion guard's check of the next command takes long enough to say
    /// so (`waiting`), or answered.
    pub(crate) fn guard(&mut self, waiting: bool) {
        if waiting {
            self.state["activePlanActivityItemId"] = json!(GUARD);
            self.state["planActivity"] = json!({"kind":GUARD});
        } else if self.state["activePlanActivityItemId"] == GUARD {
            self.state["activePlanActivityItemId"] = Value::Null;
            self.state["planActivity"] = Value::Null;
        } else {
            return;
        }
        self.plan();
    }
    pub fn push(&mut self, method: &str, params: &Value) {
        self.remember_paths(method, params);
        let event_thread = params["threadId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| params["thread"]["id"].as_str());
        if let (Some(root), Some(event)) = (self.state["threadId"].as_str(), event_thread) {
            if !root.is_empty() && !event.is_empty() && root != event {
                let child_turn = params["turn"]["id"].as_str().map(str::trim).filter(|s| !s.is_empty());
                match child_turn.filter(|_| method == "turn/started") {
                    Some(turn) => match self.subagent_turns.iter_mut().find(|(thread, _)| thread == event) {
                        Some(entry) => entry.1 = turn.into(),
                        None => self.subagent_turns.push((event.into(), turn.into())),
                    },
                    None if method == "turn/completed" => self.subagent_turns.retain(|(thread, _)| thread != event),
                    None => {}
                }
                let events = self.subagents.forward(method, params, event);
                self.subagent_actions(events);
                return;
            }
        }
        let delegated = self.subagents.observe_root(method, params);
        self.subagent_actions(delegated);
        let repeated = self
            .startup_notices
            .as_mut()
            .is_some_and(|filter| filter.repeats(method, params, !self.state["turnId"].is_null()));
        if !repeated {
            self.actions
                .push(json!({"kind":"protocol_event","method":method,"params":params}));
        }
        if method == "thread/started" {
            if let Some(id) = params["thread"]["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    params["threadId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
            {
                self.state["threadId"] = json!(id);
            }
        }
        if method == "turn/started" {
            if self.usage.turn_started() {
                self.state["usage"] = Value::Null;
            }
            if let Some(id) = params["turn"]["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    params["turnId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
            {
                self.state["turnId"] = json!(id);
            }
            self.prefill(true);
        }
        let user_echo = ["item/started", "item/completed"].contains(&method)
            && params["item"]["type"] == "userMessage";
        if method != "turn/started" && !user_echo {
            self.prefill(false);
        }
        if method == "turn/plan/updated" {
            let plan = read_plan("plan", &visible_item(params, &self.known));
            if !plan.is_null() {
                self.update_plan(plan);
            }
        }
        if method == "item/started" || method == "item/completed" {
            let item = &params["item"];
            let item_type = item["type"].as_str().unwrap_or("unknown");
            let count = self
                .counts
                .get(item_type)
                .and_then(Value::as_u64)
                .unwrap_or(0)
                + 1;
            self.counts.insert(item_type.into(), json!(count));
            if item.is_object() {
                let id = item["id"].as_str().map(str::trim).filter(|s| !s.is_empty());
                let display = visible_item(item, &self.known);
                let plan = read_plan(item_type, &display);
                if !plan.is_null() {
                    self.update_plan(plan);
                }
                if method == "item/started" {
                    if let Some(id) = id {
                        let activity = classify_activity(item_type, &display);
                        if !activity.is_null() {
                            self.state["activePlanActivityItemId"] = json!(id);
                            self.state["planActivity"] = activity;
                            self.plan();
                        }
                    }
                }
                if method == "item/completed"
                    && id.is_some()
                    && id == self.state["activePlanActivityItemId"].as_str()
                {
                    self.state["activePlanActivityItemId"] = Value::Null;
                    self.state["planActivity"] = Value::Null;
                    self.plan();
                }
                if method == "item/completed"
                    && item_type == "agentMessage"
                    && item["text"].is_string()
                {
                    self.state["assistantMessage"] = json!(owner(
                        item["text"].as_str().unwrap_or_default(),
                        &self.known
                    ));
                }
            }
        }
        if method == "thread/tokenUsage/updated" {
            self.actions.push(json!({"kind":"token_usage","value":if params.is_object(){params.clone()}else{json!({})}}));
            self.state["usage"] = self.usage.add(&params["tokenUsage"]);
            // A run that names no model has no selected model to attest a window for.
            self.state["contextWindow"] = if self.model.is_empty() { Value::Null } else { read_context_window(
                &json!({"tokenUsage":params["tokenUsage"],"selectedModelId":self.model,"connectionId":self.connection,"threadId":params["threadId"].as_str().filter(|s|!s.is_empty()).map_or(self.state["threadId"].clone(),|s|json!(s)),"turnId":params["turnId"].as_str().filter(|s|!s.is_empty()).map_or(self.state["turnId"].clone(),|s|json!(s)),"localEngine":self.local_engine}),
            ) };
        }
        if method == "error" {
            self.actions.push(json!({"kind":"transport_error","value":if params.is_object(){params.clone()}else{json!({})}}));
        }
        if method == "turn/completed" && self.state["terminalSettled"] != true {
            self.state["terminalSettled"] = json!(true);
            self.actions.push(json!({"kind":"terminal","value":if params["turn"].is_object(){params["turn"].clone()}else if params.is_object(){params.clone()}else{json!({})}}));
        }
    }
    fn update_plan(&mut self, steps: Value) {
        self.state["planCurrentStepId"] = steps
            .as_array()
            .and_then(|a| a.iter().find(|s| s["state"] == "in_progress"))
            .map_or(Value::Null, |s| s["id"].clone());
        self.state["planSteps"] = steps;
        self.plan();
    }
    fn subagent_actions(&mut self, events: Vec<Value>) {
        for event in events {
            self.actions.push(json!({"kind":"protocol_event","method":"codevalanche/subagentThreadEvent","params":event}));
        }
    }
    pub fn snapshot(&self) -> Value {
        // The TypeScript owner's state carries `subagents: {isAgent, turns}`;
        // as JSON the function drops and the turns Map writes `{}`.
        let mut state = self.state.clone();
        state["subagents"] = json!({"turns":{}});
        json!({"actions":self.actions,"state":state,"itemCounts":self.counts,"paths":self.paths.iter().map(|(key,value)|json!([key,value])).collect::<Vec<_>>()})
    }
}

fn visible_item(value: &Value, known: &[String]) -> Value {
    let mut item = value.clone();
    for field in ["command", "query"] {
        if let Some(text) = item[field].as_str() {
            item[field] = json!(owner(text, known));
        }
    }
    if let Some(command) = item["command"].as_array_mut() {
        for word in command {
            if let Some(text) = word.as_str() {
                *word = json!(owner(text, known));
            }
        }
    }
    if let Some(actions) = item["commandActions"].as_array_mut() {
        for action in actions {
            if let Some(text) = action["command"].as_str() {
                action["command"] = json!(owner(text, known));
            }
        }
    }
    for field in ["plan", "items", "todos"] {
        if let Some(steps) = item.get_mut(field).and_then(Value::as_array_mut) {
            for step in steps {
                for key in ["step", "text", "content", "title"] {
                    if let Some(text) = step[key].as_str() {
                        step[key] = json!(owner(text, known));
                    }
                }
            }
        }
    }
    item
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_that_names_no_model_attests_no_context_window_but_keeps_its_token_counts() {
        let usage = json!({"threadId":"thread","turnId":"turn","tokenUsage":{"last":{"totalTokens":12},"total":{"inputTokens":8,"cachedInputTokens":2,"outputTokens":4,"reasoningOutputTokens":1},"modelContextWindowTokens":200000}});
        for (model, attested) in [("a-model", true), ("", false)] {
            let mut projector = NotificationProjector::new(model, "connection");
            projector.push("thread/tokenUsage/updated", &usage);
            assert_eq!(projector.state()["contextWindow"].is_object(), attested, "{model:?}");
            assert!(projector.state()["usage"].is_object(), "{model:?}");
        }
    }

    fn reading(last: [u64; 4], total: Option<[u64; 4]>) -> Value {
        let part = |[i, c, o, r]: [u64; 4]| json!({"inputTokens": i, "cachedInputTokens": c, "outputTokens": o, "reasoningOutputTokens": r, "totalTokens": i + o});
        let mut usage = json!({"last": part(last)});
        if let Some(total) = total {
            usage["total"] = part(total);
        }
        json!({"threadId": "thread", "turnId": "turn", "tokenUsage": usage})
    }

    #[test]
    fn a_run_s_usage_adds_every_model_request_of_the_turn_not_only_the_last() {
        let mut projector = NotificationProjector::new("gpt-5.5", "connection");
        projector.set_thread_id("thread");
        // The thread already held 1,000 input tokens from earlier turns.
        projector.push("thread/tokenUsage/updated", &reading([100, 60, 10, 2], Some([1_100, 660, 110, 22])));
        projector.push("thread/tokenUsage/updated", &reading([300, 250, 20, 4], Some([1_400, 910, 130, 26])));
        // The same reading sent twice counts once.
        projector.push("thread/tokenUsage/updated", &reading([300, 250, 20, 4], Some([1_400, 910, 130, 26])));
        assert_eq!(projector.state()["usage"], json!({"input_tokens": 400, "cached_input_tokens": 310, "output_tokens": 30, "reasoning_output_tokens": 6}));
    }

    /// Codex 0.179 sends the resumed thread's last reading again, under the
    /// old turn's id, before `turn/started` (seen with the real program).
    #[test]
    fn a_resumed_thread_s_replayed_reading_is_not_counted_as_this_run_s_tokens() {
        let mut projector = NotificationProjector::new("gpt-5.5", "connection");
        projector.push("thread/tokenUsage/updated", &reading([700, 0, 20, 0], Some([1_500, 0, 60, 0])));
        projector.push("turn/started", &json!({"threadId": "thread", "turn": {"id": "turn-2"}}));
        assert!(projector.state()["usage"].is_null(), "nothing of this turn was reported yet");
        projector.push("thread/tokenUsage/updated", &reading([800, 100, 5, 1], Some([2_300, 100, 65, 1])));
        let own = json!({"input_tokens": 800, "cached_input_tokens": 100, "output_tokens": 5, "reasoning_output_tokens": 1});
        assert_eq!(projector.state()["usage"], own);
        // A second turn of the same run keeps what the first one used.
        projector.push("turn/started", &json!({"threadId": "thread", "turn": {"id": "turn-3"}}));
        assert_eq!(projector.state()["usage"], own);
    }

    #[test]
    fn readings_without_a_total_add_up_and_a_new_thread_keeps_what_was_counted() {
        let mut lasts = NotificationProjector::new("gpt-5.5", "connection");
        lasts.push("thread/tokenUsage/updated", &reading([10, 5, 2, 0], None));
        lasts.push("thread/tokenUsage/updated", &reading([20, 15, 3, 1], None));
        assert_eq!(lasts.state()["usage"], json!({"input_tokens": 30, "cached_input_tokens": 20, "output_tokens": 5, "reasoning_output_tokens": 1}));

        let mut restarted = NotificationProjector::new("gpt-5.5", "connection");
        restarted.push("thread/tokenUsage/updated", &reading([100, 0, 10, 0], Some([500, 0, 50, 0])));
        restarted.push("thread/tokenUsage/updated", &reading([40, 0, 4, 0], Some([540, 0, 54, 0])));
        // The total went down: a fresh thread under the same run.
        restarted.push("thread/tokenUsage/updated", &reading([30, 0, 3, 0], Some([30, 0, 3, 0])));
        assert_eq!(restarted.state()["usage"], json!({"input_tokens": 170, "cached_input_tokens": 0, "output_tokens": 17, "reasoning_output_tokens": 0}));
    }
}

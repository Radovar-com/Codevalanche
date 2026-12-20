//! Composes the notification owner, timed output producer and deduplicated
//! plan envelopes. Host-owned callbacks remain explicit control actions.
use crate::{NotificationProjector, OutputProjector};
use serde_json::{json, Value};
pub struct CodexEventAdapter {
    owner: NotificationProjector,
    output: OutputProjector,
    events: Vec<Value>,
    controls: Vec<Value>,
    last_plan: Option<Value>,
    base_time: i64,
    now: u64,
}
impl CodexEventAdapter {
    pub fn new(model: &str, connection: &str, known: Vec<String>, base_time_ms: i64) -> Self {
        let mut owner = NotificationProjector::new(model, connection);
        owner.set_known_secrets(known.clone());
        owner.set_startup_notices(crate::StartupNoticeFilter::new(
            crate::StartupNoticeRegistry::default(),
            "",
            "",
        ));
        Self {
            owner,
            output: OutputProjector::new(known),
            events: Vec::new(),
            controls: Vec::new(),
            last_plan: None,
            base_time: base_time_ms,
            now: 0,
        }
    }
    pub fn set_startup_notices(&mut self, filter: crate::StartupNoticeFilter) {
        self.owner.set_startup_notices(filter);
    }
    pub fn set_thread_id(&mut self, id: &str) {
        self.owner.set_thread_id(id);
    }
    /// `readLocalEngineContextWindow`: the loaded window of a managed engine
    /// run, which the context meter takes in place of the CLI's own number.
    pub fn set_local_engine_context(&mut self, effective: Option<u64>, maximum: Option<u64>) {
        self.owner.set_local_engine_context(effective, maximum);
    }
    pub fn set_image_store(&mut self, store: Box<dyn FnMut(&str) -> crate::ImageStoreResult>) {
        self.output.set_image_store(store);
    }
    pub fn state(&self) -> &Value {
        self.owner.state()
    }
    /// Subagent control: whether `thread_id` is one of the run's own agents,
    /// and its running turn.
    pub fn subagent(&self, thread_id: &str) -> Option<Option<&str>> {
        self.owner.is_subagent(thread_id).then(|| self.owner.subagent_turn(thread_id))
    }
    pub fn deadline_ms(&self) -> Option<u64> {
        self.output.deadline_ms()
    }
    pub fn advance(&mut self, at_ms: u64) {
        self.now = at_ms;
        self.output.advance(at_ms);
        self.events.extend(self.output.take_events());
    }
    pub fn push(&mut self, method: &str, params: Value, at_ms: u64) {
        self.advance(at_ms);
        self.owner.push(method, &params);
        for action in self.owner.take_actions() {
            match action["kind"].as_str() {
                Some("protocol_event") => {
                    self.output.push(
                        action["method"].as_str().unwrap_or(""),
                        action["params"].clone(),
                    );
                    self.events.extend(self.output.take_events());
                }
                Some("plan") => {
                    let candidate = json!({"steps":action["steps"],"currentStepId":action["currentStepId"],"activity":action["activity"]});
                    if self.last_plan.as_ref() == Some(&candidate) {
                        continue;
                    }
                    self.last_plan = Some(candidate);
                    let timestamp = self
                        .base_time
                        .saturating_add(at_ms.min(i64::MAX as u64) as i64);
                    let updated = chrono::DateTime::from_timestamp_millis(timestamp)
                        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into());
                    let frame = json!({"format":"codevalanche.agent_plan.v1","source":"codex_app_server","planId":"codex_plan","steps":action["steps"],"currentStepId":action["currentStepId"],"activity":action["activity"],"updatedAt":updated});
                    self.events.push(json!({"kind":"stdout","text":format!("{}\n",crate::wire_json::stringify(&frame))}));
                }
                _ => self.controls.push(action),
            }
        }
    }
    pub fn finish(&mut self) {
        self.output.finish();
        self.events.extend(self.output.take_events());
    }
    pub fn take_events(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.events)
    }
    pub fn take_controls(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.controls)
    }
    pub fn snapshot(&mut self) -> Value {
        self.finish();
        let safe = self.output.safe_answer();
        self.events.extend(self.output.take_events());
        let state = self.owner.snapshot();
        json!({"events":self.events,"controls":self.controls,"state":state["state"],"itemCounts":state["itemCounts"],"paths":state["paths"],"raw":self.output.raw_answer(),"safe":safe})
    }
}

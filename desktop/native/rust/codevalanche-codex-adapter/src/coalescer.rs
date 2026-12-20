//! Lossless adjacent-delta batching. The host drives the monotonic clock and
//! schedules `deadline_ms`; protocol boundaries flush synchronously.
use serde_json::{json, Value};
struct Pending {
    method: String,
    params: Value,
    key: String,
    parts: Vec<String>,
    bytes: usize,
}
pub struct OutputCoalescer {
    window_ms: u64,
    max_bytes: usize,
    leading: bool,
    pending: Option<Pending>,
    timer: Option<u64>,
    window_key: Option<String>,
    now: u64,
    events: Vec<Value>,
}
impl Default for OutputCoalescer {
    fn default() -> Self {
        Self::new(100, 32 * 1024, true)
    }
}
impl OutputCoalescer {
    pub fn new(window_ms: u64, max_bytes: usize, leading: bool) -> Self {
        Self {
            window_ms,
            max_bytes,
            leading,
            pending: None,
            timer: None,
            window_key: None,
            now: 0,
            events: Vec::new(),
        }
    }
    pub fn advance(&mut self, now: u64) {
        while let Some(deadline) = self.timer.filter(|d| *d <= now) {
            self.now = deadline;
            self.timer = None;
            self.flush();
        }
        self.now = now;
    }
    pub fn deadline_ms(&self) -> Option<u64> {
        self.timer
    }
    pub fn push(&mut self, method: &str, params: Value) {
        if ![
            "item/commandExecution/outputDelta",
            "item/agentMessage/delta",
        ]
        .contains(&method)
            || !params.is_object()
            || !params["delta"].is_string()
            || !["threadId", "turnId", "itemId"]
                .iter()
                .all(|key| params[*key].as_str().is_some_and(|s| !s.is_empty()))
        {
            self.flush();
            self.events.push(json!({"method":method,"params":params}));
            return;
        }
        let mut identity = params;
        let delta = identity
            .as_object_mut()
            .and_then(|v| v.shift_remove("delta"))
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        let key = crate::wire_json::stringify(&json!([method, identity]));
        let bytes = delta.len();
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.key != key || p.bytes.saturating_add(bytes) > self.max_bytes)
        {
            self.flush();
        }
        let current = self.pending.get_or_insert_with(|| Pending {
            method: method.into(),
            params: identity,
            key: key.clone(),
            parts: Vec::new(),
            bytes: 0,
        });
        current.parts.push(delta);
        current.bytes = current.bytes.saturating_add(bytes);
        if current.bytes >= self.max_bytes {
            self.flush();
        } else if self.timer.is_none() {
            if self.leading {
                self.flush();
            } else {
                self.timer = Some(self.now.saturating_add(self.window_ms));
            }
        } else if self.leading && self.window_key.as_ref() != Some(&key) {
            self.flush();
        }
    }
    pub fn flush(&mut self) {
        if self.leading && self.pending.is_none() {
            return;
        }
        self.timer = None;
        let Some(mut current) = self.pending.take() else {
            return;
        };
        current.params["delta"] = json!(current.parts.join(""));
        self.events
            .push(json!({"method":current.method,"params":current.params}));
        if self.leading {
            self.window_key = Some(current.key);
            self.timer = Some(self.now.saturating_add(self.window_ms));
        }
    }
    pub fn take_events(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.events)
    }
}

pub use codevalanche_agent_runtime::{AgentError, AgentResult};
#[path = "../src/sse/protocol.rs"]
mod protocol;
#[path = "../src/sse/pump.rs"]
mod pump;
use serde_json::{json, Value};
use std::time::Duration;
struct Timeline {
    base: i64,
    now: i64,
    duration: i64,
    mode: String,
    scheduled: Vec<Value>,
    frames: Vec<String>,
    wakes: Vec<i64>,
}
impl Timeline {
    fn visible(&self) -> Vec<Value> {
        self.scheduled
            .iter()
            .filter(|row| row["at"].as_i64().unwrap() <= self.now)
            .map(|row| row["event"].clone())
            .collect()
    }
}

struct Observer {
    timeline: Timeline,
    ended: bool,
    cancelled: bool,
}
impl pump::PumpPort for Observer {
    fn now_ms(&self) -> i64 {
        self.timeline.base + self.timeline.now
    }
    fn settled(&self) -> bool {
        self.ended
    }
    fn detached(&self) -> bool {
        self.cancelled || self.timeline.mode == "revoked" || self.timeline.now >= 500
    }
    fn available_slots(&self) -> usize {
        64
    }
    fn read_since(&mut self, _: &str, after: u64) -> AgentResult<Vec<Value>> {
        let events: Vec<_> = self
            .timeline
            .visible()
            .into_iter()
            .filter(|event| event["seq"].as_u64().unwrap() > after)
            .collect();
        if events.iter().any(|event| {
            matches!(
                event["kind"].as_str(),
                Some("run.finished" | "run.failed" | "run.cancelled")
            )
        }) {
            self.ended = true;
        }
        Ok(events)
    }
    fn heartbeat_events(&self, _: &str) -> AgentResult<Vec<Value>> {
        Ok(self.timeline.visible())
    }
    fn encode_event(&self, event: &Value) -> AgentResult<String> {
        Ok(codevalanche_projects::fs::json_stringify(event, false))
    }
    fn write(&mut self, bytes: Vec<u8>) -> AgentResult<()> {
        self.timeline.frames.push(String::from_utf8(bytes).unwrap());
        Ok(())
    }
    fn change_token(&self) -> u64 {
        0
    }
    fn wait_for_change(&mut self, _: u64, timeout: Duration) {
        self.timeline.wait_for_change(0, timeout);
        if self.timeline.mode == "detached" {
            self.cancelled = true;
        }
    }
}
impl pump::ObservationPort for Observer {
    fn cancelled(&self) -> bool {
        self.cancelled
    }
    fn identity_revoked(&self) -> bool {
        self.timeline.mode == "revoked"
    }
}

impl pump::PumpPort for Timeline {
    fn now_ms(&self) -> i64 {
        self.base + self.now
    }
    fn settled(&self) -> bool {
        self.mode == "terminal" && self.now >= 700
    }
    fn detached(&self) -> bool {
        self.now >= self.duration
    }
    fn available_slots(&self) -> usize {
        if self.mode == "backpressure" && self.now < 200 {
            0
        } else if self.mode == "lag" {
            3
        } else {
            64
        }
    }
    fn read_since(&mut self, _: &str, after: u64) -> AgentResult<Vec<Value>> {
        Ok(self
            .visible()
            .into_iter()
            .filter(|row| row["seq"].as_u64().unwrap() > after)
            .collect())
    }
    fn heartbeat_events(&self, _: &str) -> AgentResult<Vec<Value>> {
        Ok(self.visible())
    }
    fn encode_event(&self, event: &Value) -> AgentResult<String> {
        Ok(codevalanche_projects::fs::json_stringify(event, false))
    }
    fn write(&mut self, bytes: Vec<u8>) -> AgentResult<()> {
        self.frames.push(String::from_utf8(bytes).unwrap());
        Ok(())
    }
    fn change_token(&self) -> u64 {
        0
    }
    fn wait_for_change(&mut self, _: u64, timeout: Duration) {
        let next_event = self.scheduled.iter().map(|event| event["at"].as_i64().unwrap());
        let notifications = [
            self.duration,
            if self.mode == "terminal" { 700 } else { self.duration },
            if self.mode == "backpressure" { 200 } else { self.duration },
        ];
        let deadline = self.now + timeout.as_millis() as i64;
        self.now = next_event
            .chain(notifications)
            .filter(|&at| at > self.now)
            .fold(deadline, i64::min);
        self.wakes.push(self.now);
    }
}
#[test]
fn actual_pump_waits_for_delivery_capacity_settlement_or_heartbeat() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/sse-pump-node.json"
    ))
    .unwrap();
    for row in fixture["cases"].as_array().unwrap() {
        let mut port = Timeline {
            base: fixture["base"].as_i64().unwrap(),
            now: 0,
            duration: row["duration"].as_i64().unwrap(),
            mode: row["mode"].as_str().unwrap().into(),
            scheduled: row["scheduled"].as_array().unwrap().clone(),
            frames: vec![],
            wakes: vec![],
        };
        let result = pump::pump(
            &mut port,
            fixture["runId"].as_str().unwrap(),
            protocol::initial(0).unwrap(),
        )
        .unwrap();
        assert_eq!(result, row["result"], "{}", row["mode"]);
        let mut frames = row["frames"].clone();
        let wakes: &[i64] = match port.mode.as_str() {
            "silence" => {
                // The old polling fixture deferred an already due heartbeat by 50 ms.
                frames[3] = json!(frames[3].as_str().unwrap().replace("450", "400"));
                &[200, 400, 10_400, 11_000]
            }
            "lag" => &[300, 1000],
            "backpressure" => &[200, 400, 1000],
            "terminal" => &[200, 400, 600, 700],
            mode => panic!("unknown fixture mode: {mode}"),
        };
        assert_eq!(json!(port.frames), frames, "{}", row["mode"]);
        assert_eq!(port.wakes, wakes, "{}", row["mode"]);
    }
}

#[test]
fn invalid_cursor_keeps_its_code_in_the_execution_error_message() {
    let mut port = Observer {
        timeline: Timeline {
            base: 0,
            now: 0,
            duration: 1,
            mode: String::new(),
            scheduled: vec![],
            frames: vec![],
            wakes: vec![],
        },
        ended: false,
        cancelled: false,
    };
    let error = pump::pump(&mut port, "synthetic", json!({})).unwrap_err();
    assert_eq!(error.code, "agent_stream_state_invalid");
    assert_eq!(error.message, "Invalid native stream cursor.");
    let frame = codevalanche_agent_runtime::http::runs::execution::error_frame(
        pump::execution_error_message(&error),
    );
    assert_eq!(frame, b"event: error\ndata: {\"message\":\"agent_stream_state_invalid\"}\n\n");
    assert!(port.timeline.frames.is_empty());
    let other = AgentError::new(500, "read_failed", "Different diagnostic.");
    assert_eq!(pump::execution_error_message(&other), other.message);
}

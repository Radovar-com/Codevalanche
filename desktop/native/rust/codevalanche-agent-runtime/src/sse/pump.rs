use super::protocol;
use crate::AgentResult;
use serde_json::{json, Value};
use std::time::Duration;
pub struct DeliveryRead {
    pub projection: Value,
}
fn cursor(state: &Value) -> AgentResult<u64> {
    state["lastObservedSeq"].as_u64().ok_or_else(|| {
        crate::AgentError::new(500, "agent_stream_state_invalid", "Invalid native stream cursor.")
    })
}
// The execution SSE envelope has only a message field. Keep the diagnostic on
// the error itself and send the stable cursor code to the localized client.
pub(crate) fn execution_error_message(error: &crate::AgentError) -> &str {
    match error.code.as_str() {
        "agent_stream_state_invalid" => &error.code,
        _ => &error.message,
    }
}
pub trait PumpPort {
    fn now_ms(&self) -> i64;
    fn settled(&self) -> bool;
    fn detached(&self) -> bool;
    fn available_slots(&self) -> usize;
    fn read_since(&mut self, run_id: &str, after: u64) -> AgentResult<Vec<Value>>;
    fn delivery_plan(&mut self, run_id: &str, state: &Value) -> AgentResult<DeliveryRead> {
        let after = cursor(state)?;
        let fresh = self.read_since(run_id, after)?;
        let projection = protocol::plan(
            &json!({"state":state,"runId":run_id,"logId":protocol::LOG_ID,"events":fresh,"availableSlots":self.available_slots()}),
        )?;
        Ok(DeliveryRead { projection })
    }
    fn heartbeat_events(&self, run_id: &str) -> AgentResult<Vec<Value>>;
    fn encode_event(&self, event: &Value) -> AgentResult<String>;
    fn write(&mut self, bytes: Vec<u8>) -> AgentResult<()>;
    fn write_event(&mut self, event: &Value) -> AgentResult<()> {
        let data = self.encode_event(event)?;
        self.write(protocol::frame("agent_event", &data))
    }
    // The projected prefix may omit some or all prefetched events on lag.
    fn release_window(&mut self) {}
    fn deliver(&mut self, projection: &Value) -> AgentResult<()> {
        let deliveries = projection["deliveries"].as_array().ok_or_else(|| {
            crate::AgentError::new(500, "native_stream_plan_invalid", "native_stream_plan_invalid")
        })?;
        for delivery in deliveries {
            if self.detached() {
                break;
            }
            if delivery["type"] == "event" {
                self.write_event(&delivery["event"])?;
            } else {
                let data = codevalanche_projects::fs::json_stringify(&delivery["lagged"], false);
                self.write(protocol::frame("lagged", &data))?;
            }
        }
        self.release_window();
        Ok(())
    }
    fn change_token(&self) -> u64;
    fn wait_for_change(&mut self, before: u64, timeout: Duration);
}
pub fn pump(
    port: &mut dyn PumpPort,
    run_id: &str,
    mut state: Value,
) -> AgentResult<Value> {
    let mut last_frame = port.now_ms();
    let interval = protocol::HEARTBEAT_INTERVAL_MS as i64;
    while !port.settled() {
        if port.detached() {
            break;
        }
        let token = port.change_token();
        let before = cursor(&state)?;
        let projection = port.delivery_plan(run_id, &state)?.projection;
        port.deliver(&projection)?;
        state = projection["state"].clone();
        if port.detached() {
            break;
        }
        if cursor(&state)? > before {
            last_frame = port.now_ms();
        } else {
            let now = port.now_ms();
            if protocol::heartbeat_due(&json!({"nowMs":now,"lastFrameAtMs":last_frame})) {
                let beat = protocol::heartbeat(
                    &json!({"runId":run_id,"nowMs":now,"events":port.heartbeat_events(run_id)?}),
                )?;
                port.write(protocol::frame(
                    "heartbeat",
                    &codevalanche_projects::fs::json_stringify(&beat, false),
                ))?;
                last_frame = now;
            }
        }
        if !port.settled() {
            let elapsed = port.now_ms().saturating_sub(last_frame).max(0);
            let remaining = interval.saturating_sub(elapsed).max(0) as u64;
            port.wait_for_change(token, Duration::from_millis(remaining));
        }
    }
    Ok(state)
}

pub const OBSERVATION_MAX_MS: u64 = 600_000;
pub(crate) const OBSERVE_RENEW: &str = "renew";
pub(crate) const OBSERVE_SETTLED: &str = "settled";
pub trait ObservationPort: PumpPort {
    fn observed_sequence(&self, planned: u64) -> u64 {
        planned
    }
    fn cancelled(&self) -> bool;
    fn identity_revoked(&self) -> bool;
}
/// Observation owns no actor and cannot start, stop, settle, or cancel productive work.
pub fn observe(port: &mut dyn ObservationPort, run_id: &str, after: u64) -> AgentResult<Value> {
    let mut state = protocol::initial(after)?;
    match pump(port, run_id, state.clone()) {
        Ok(next) => state = next,
        Err(error) => {
            let data =
                codevalanche_projects::fs::json_stringify(&json!({"message":error.message}), false);
            let _ = port.write(protocol::frame("error", &data));
            return Ok(state);
        }
    }
    // A window can expire with bytes still waiting for a queue slot.
    // Renew only through the last complete event (or replay notification).
    let planned = cursor(&state)?;
    let observed = port.observed_sequence(planned);
    if observed < planned {
        state = protocol::initial(observed)?;
    }
    if !port.cancelled() {
        let (kind, data) = if port.identity_revoked() {
            (
                "error",
                json!({"message":"codevalanche_agent_run_identity_revoked"}),
            )
        } else {
            (
                "observe_end",
                json!({"runId":run_id,"reason":if port.settled() && planned == observed {OBSERVE_SETTLED}else{OBSERVE_RENEW},"lastObservedSeq":state["lastObservedSeq"]}),
            )
        };
        port.write(protocol::frame(
            kind,
            &codevalanche_projects::fs::json_stringify(&data, false),
        ))?;
    }
    Ok(state)
}

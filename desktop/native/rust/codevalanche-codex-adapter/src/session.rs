//! Process-backed app-server session. Startup calls may be bounded; productive
//! turns have no default deadline. Server requests are surfaced for the owner.
use crate::{AdapterError, Protocol};
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
/// P15: events read from the CLI and not yet taken by `next_event`. `wait`
/// reads without taking, so without this a caller that only waits would let
/// the queue grow with the CLI's output. Past it the session fails, as an
/// over-long protocol line fails it.
const EVENT_QUEUE_CEILING: usize = 65_536;

// Synchronous requests cannot wait on a queue only the same caller can
// drain. Apply the existing invalid_output policy to bytes as well as count,
// before moving any part of the batch. The live reader pops before polling.
const EVENT_QUEUE_BYTES: usize = 32 * 1024 * 1024;

struct EventQueue {
    items: VecDeque<(Value, usize)>,
    bytes: usize,
}

impl EventQueue {
    fn new() -> Self {
        Self { items: VecDeque::new(), bytes: 0 }
    }

    fn pop_front(&mut self) -> Option<Value> {
        let (event, cost) = self.items.pop_front()?;
        self.bytes -= cost;
        Some(event)
    }

    fn drain(&mut self) -> Vec<Value> {
        self.bytes = 0;
        self.items.drain(..).map(|(value, _)| value).collect()
    }
}

// Charge owned string capacity and JSON nodes, including nested tool input.
// No reserialization, cloning or scanning earlier batches on each insert.
fn event_bytes(event: &Value) -> usize {
    use std::mem::size_of;
    size_of::<Value>() + match event {
        Value::String(text) => text.capacity(),
        Value::Array(values) => {
            (values.capacity() - values.len()) * size_of::<Value>()
                + values.iter().map(event_bytes).sum::<usize>()
        }
        Value::Object(map) => map.iter().map(|(key, value)| {
            size_of::<String>() + key.capacity() + event_bytes(value)
        }).sum(),
        _ => 0,
    }
}

fn admit_events(events: &mut EventQueue, more: Vec<Value>) -> Result<(), AdapterError> {
    let before = events.items.len();
    if before.saturating_add(more.len()) > EVENT_QUEUE_CEILING {
        return Err(AdapterError::new("invalid_output"));
    }
    let mut bytes = events.bytes;
    for event in more {
        let cost = event_bytes(&event);
        if cost > EVENT_QUEUE_BYTES - bytes {
            events.items.truncate(before);
            return Err(AdapterError::new("invalid_output"));
        }
        bytes += cost;
        events.items.push_back((event, cost));
    }
    events.bytes = bytes;
    Ok(())
}

pub struct Session {
    process: AgentProcess,
    protocol: Protocol,
    events: EventQueue,
    stderr_bytes: u64,
    stderr_hash: Sha256,
    disposed: bool,
    direct_exit_observed: Option<Instant>,
    exit_reported: bool,
}
/// A start whose helper could not be shown gone; every other start failure
/// (`process_failed`) left nothing running.
pub const PROCESS_CLOSURE_UNCONFIRMED: &str = "process_closure_unconfirmed";
/// A helper that was alive and still starting at the limit: the PC was too busy.
pub const AGENT_START_TIMED_OUT: &str = "agent_start_timed_out";
pub const AGENT_HELPER_STOPPED: &str = "agent_helper_stopped";
fn spawn_error(error: std::io::Error) -> AdapterError {
    AdapterError::new(if error.to_string() == codevalanche_agent_process::START_CLOSURE_UNCONFIRMED {
        PROCESS_CLOSURE_UNCONFIRMED
    } else if error.to_string() == codevalanche_agent_process::START_TIMED_OUT {
        AGENT_START_TIMED_OUT
    } else if error.to_string() == codevalanche_agent_process::HELPER_EXITED {
        AGENT_HELPER_STOPPED
    } else {
        "process_failed"
    })
}
impl Session {
    pub fn spawn(launch: Launch, interactive: bool) -> Result<Self, AdapterError> {
        let process =
            AgentProcess::spawn(launch).map_err(spawn_error)?;
        Ok(Self::from_process(process, interactive))
    }
    pub fn spawn_with_helper_runner(
        launch: Launch,
        interactive: bool,
        runner: std::sync::Arc<dyn codevalanche_agent_process::HelperRunner>,
        before_setup: codevalanche_agent_process::BeforeSetup,
    ) -> Result<Self, AdapterError> {
        let process = AgentProcess::spawn_with_helper_runner(launch, runner, before_setup)
            .map_err(spawn_error)?;
        Ok(Self::from_process(process, interactive))
    }
    pub fn spawn_with_helper_runner_retaining_children(
        launch: Launch,
        interactive: bool,
        runner: std::sync::Arc<dyn codevalanche_agent_process::HelperRunner>,
        before_setup: codevalanche_agent_process::BeforeSetup,
    ) -> Result<Self, AdapterError> {
        let process = AgentProcess::spawn_with_helper_runner_retaining_children(launch, runner, before_setup)
            .map_err(spawn_error)?;
        Ok(Self::from_process(process, interactive))
    }
    fn from_process(process: AgentProcess, interactive: bool) -> Self {
        Self {
            process,
            protocol: Protocol::new(interactive),
            events: EventQueue::new(),
            stderr_bytes: 0,
            stderr_hash: Sha256::new(),
            disposed: false,
            direct_exit_observed: None,
            exit_reported: false,
        }
    }
    pub fn spawn_metadata(launch: Launch) -> Result<Self, AdapterError> {
        let mut session = Self::spawn(launch, false)?;
        session.protocol = Protocol::metadata(false);
        Ok(session)
    }
    fn write(&mut self, frame: &Value) -> Result<(), AdapterError> {
        let mut bytes = crate::wire_json::stringify(frame).into_bytes();
        bytes.push(b'\n');
        self.process
            .write(&bytes)
            .map_err(|_| AdapterError::new("process_failed"))
    }
    pub fn send_request(&mut self, method: &str, params: Value) -> Result<u64, AdapterError> {
        let frame = self.protocol.request(method, params)?;
        let id = frame["id"]
            .as_u64()
            .ok_or_else(|| AdapterError::new("invalid_output"))?;
        self.write(&frame)?;
        Ok(id)
    }
    pub fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, AdapterError> {
        self.request_with_options(method, params, timeout, true, None)
    }
    pub fn request_with_options(
        &mut self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
        session_scope: bool,
        startup_phase: Option<&str>,
    ) -> Result<Value, AdapterError> {
        if timeout.is_some_and(|t| t.is_zero()) {
            return Err(AdapterError::new("invalid_output"));
        }
        let id = self.send_request(method, params)?;
        let deadline = timeout.and_then(|t| Instant::now().checked_add(t));
        loop {
            if let Some(response) = self.protocol.take_response(id) {
                return response_result(response);
            }
            if let Some(deadline) = deadline {
                if Instant::now() >= deadline {
                    self.protocol.timeout(id, session_scope, startup_phase);
                    if session_scope {
                        let _ = self.process.stop();
                    }
                    continue;
                }
            }
            let remaining = deadline.map(|d| d.saturating_duration_since(Instant::now()));
            if let Err(error) = self.pump(remaining) {
                if error.code != "timeout" {
                    return Err(error);
                }
            }
        }
    }
    pub fn has_response(&self, id: u64) -> bool {
        self.protocol.has_response(id)
    }
    pub fn take_response(&mut self, id: u64) -> Option<Result<Value, AdapterError>> {
        self.protocol.take_response(id).map(response_result)
    }
    pub fn notify(&mut self, method: &str) -> Result<(), AdapterError> {
        let frame = self.protocol.notify(method)?;
        self.write(&frame)
    }
    pub fn respond(
        &mut self,
        id: Value,
        result: Value,
        error: Option<Value>,
    ) -> Result<(), AdapterError> {
        let frame = self.protocol.respond(id, result, error)?;
        self.write(&frame)
    }
    pub fn next_event(&mut self, timeout: Option<Duration>) -> Result<Value, AdapterError> {
        let deadline = timeout.and_then(|t| Instant::now().checked_add(t));
        loop {
            if let Some(event) = self.events.pop_front() {
                return Ok(event);
            }
            self.pump(deadline.map(|d| d.saturating_duration_since(Instant::now())))?;
        }
    }
    /// A response without a public event is also activity. Consume at most one event.
    pub fn poll_parked(&mut self, timeout: Duration) -> Result<Option<Value>, AdapterError> {
        if let Some(event) = self.events.pop_front() {
            return Ok(Some(event));
        }
        self.pump(Some(timeout))?;
        Ok(self.events.pop_front())
    }
    /// Reads what the CLI wrote for up to `timeout` and keeps every event for
    /// `next_event`; only a response becomes visible to `take_response`.
    pub fn wait(&mut self, timeout: Duration) -> Result<(), AdapterError> {
        self.pump(Some(timeout))
    }
    pub fn child_exit_code(&self) -> Option<i32> { self.process.child_exit_code() }
    /// Ends the app-server alone; what it started stays in the containment.
    pub fn end_app_server(&mut self) -> std::io::Result<bool> { self.process.end_direct_child() }
    fn pump(&mut self, timeout: Option<Duration>) -> Result<(), AdapterError> {
        let deadline = timeout.and_then(|t| Instant::now().checked_add(t));
        loop {
            self.protocol.healthy()?;
            let wait = deadline
                .map(|d| d.saturating_duration_since(Instant::now()))
                .unwrap_or(Duration::from_secs(60));
            match self.process.recv_timeout(wait) {
                Ok(ProcessEvent::Stdout(bytes)) => {
                    self.protocol.feed(&bytes);
                }
                Ok(ProcessEvent::Stderr(bytes)) => {
                    self.stderr_bytes += bytes.len() as u64;
                    self.stderr_hash.update(&bytes);
                }
                Ok(ProcessEvent::Exit(_)) => {
                    self.exit_reported = true;
                    self.protocol.end();
                    self.protocol.process_closed();
                }
                Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
                    if self.process.child_exit_code().is_some() {
                        let observed = self.direct_exit_observed.get_or_insert_with(Instant::now);
                        if observed.elapsed() >= Duration::from_secs(2) {
                            self.protocol.end();
                            self.protocol.process_closed();
                            return Err(AdapterError::new("process_closed"));
                        }
                    }
                    if deadline.is_none() {
                        continue;
                    }
                    return Err(AdapterError::new("timeout"));
                }
                Err(_) => {
                    self.protocol.process_closed();
                }
            }
            let more = self.protocol.take_events();
            if let Err(error) = admit_events(&mut self.events, more).and_then(|()| self.protocol.healthy()) {
                let _ = self.process.stop();
                return Err(error);
            }
            return Ok(());
        }
    }
    pub fn stderr_telemetry(&self) -> (u64, String) {
        (
            self.stderr_bytes,
            format!("{:x}", self.stderr_hash.clone().finalize()),
        )
    }
    /// The helper reported that the CLI exited.
    pub fn cli_exited(&self) -> bool {
        self.exit_reported || self.process.child_exit_code().is_some()
    }
    pub fn dispose(&mut self) -> Result<(), AdapterError> {
        self.close(false)
    }
    /// [`Session::dispose`] when the app asked for the CLI to end, which its
    /// runner may already have done: the connection that broke with it, or a line
    /// it cut in half, is no failure. A CLI that had exited by itself, output
    /// refused before and a closure not confirmed still are.
    pub fn dispose_on_request(&mut self) -> Result<(), AdapterError> {
        self.close(true)
    }
    fn close(&mut self, requested: bool) -> Result<(), AdapterError> {
        if self.disposed {
            return Ok(());
        }
        self.disposed = true;
        let tail = self
            .process
            .stop_and_drain()
            .map_err(|_| AdapterError::new("process_failed"))?;
        for event in tail {
            match event {
                ProcessEvent::Stdout(bytes) => self.protocol.feed(&bytes),
                ProcessEvent::Stderr(bytes) => {
                    self.stderr_bytes += bytes.len() as u64;
                    self.stderr_hash.update(&bytes);
                }
                ProcessEvent::Exit(_) => self.exit_reported = true,
            }
        }
        let cut = requested && !self.cli_exited();
        if !cut {
            self.protocol.end();
        }
        let more = self.protocol.take_events();
        let admitted = admit_events(&mut self.events, more);
        self.protocol.dispose();
        admitted?;
        match self.protocol.failure() {
            Some(error) if !cut || error.code != "process_failed" => Err(error.clone()),
            _ => Ok(()),
        }
    }
    pub fn closure_confirmed(&self) -> bool {
        self.process.closure_confirmed()
    }
    /// S4: the processes of this containment created since a turn's start
    /// (`began`), counted by the helper; see `AgentProcess::turn_processes`.
    pub fn turn_processes(
        &mut self,
        began: codevalanche_agent_process::turn_processes::TurnBegan,
        wait: Duration,
    ) -> std::io::Result<Option<(u32, u32)>> {
        self.process.turn_processes(began, wait)
    }
    pub fn drain_events(&mut self) -> Vec<Value> {
        self.events.drain()
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.dispose();
    }
}
fn response_result(response: Value) -> Result<Value, AdapterError> {
    if response["kind"] == "response" {
        Ok(response["result"].clone())
    } else {
        Err(AdapterError {
            code: response["code"].as_str().unwrap_or("invalid_output").into(),
            request_error_kind: response["requestErrorKind"].as_str().map(str::to_string),
            request_method: response["requestMethod"].as_str().map(str::to_string),
            protocol_error_code: response["protocolErrorCode"].as_i64(),
            startup_phase: response["startupPhase"].as_str().map(str::to_string),
        })
    }
}

#[cfg(test)]
mod event_queue_tests {
    use super::*;

    /// P15: the events a caller has not taken are capped; past the cap the
    /// session refuses instead of growing.
    #[test]
    fn p15_events_not_taken_are_capped() {
        let mut events = EventQueue::new();
        admit_events(&mut events, vec![Value::Null; EVENT_QUEUE_CEILING - 1]).unwrap();
        admit_events(&mut events, vec![Value::Null]).unwrap();
        assert_eq!(events.items.len(), EVENT_QUEUE_CEILING);
        let refused = admit_events(&mut events, vec![Value::Null]).unwrap_err();
        assert_eq!(refused.code, "invalid_output");
        assert_eq!(events.items.len(), EVENT_QUEUE_CEILING, "a refused batch adds nothing");
    }
}

#[test]
fn p15_waiting_events_fit_a_byte_budget_released_in_order() {
    let mut events = EventQueue::new();
    let mut admitted = 0;
    for _ in 0..64 {
        let item = serde_json::json!({"n":admitted, "params":{"delta":"a".repeat(1024 * 1024)}});
        if admit_events(&mut events, vec![item]).is_err() { break; }
        admitted += 1;
    }
    eprintln!("waiting={admitted} x 1 MiB");
    assert!((1..=32).contains(&admitted));
    for n in 0..admitted {
        let item = events.pop_front().unwrap();
        assert_eq!(item["n"], n);
        assert_eq!(item["params"]["delta"].as_str().unwrap().len(), 1024 * 1024);
    }
    assert_eq!(events.bytes, 0);
    let final_event = serde_json::json!({"method":"turn/completed"});
    admit_events(&mut events, vec![final_event.clone()]).unwrap();
    assert_eq!(events.pop_front().unwrap(), final_event);
}

#[test]
fn p15_byte_refusal_is_atomic_even_when_part_of_the_batch_fits() {
    let mut events = EventQueue::new();
    let first = serde_json::json!({"n":1});
    admit_events(&mut events, vec![first.clone()]).unwrap();
    let before = events.bytes;
    let large = Value::String(String::with_capacity(EVENT_QUEUE_BYTES));
    let err = admit_events(&mut events, vec![Value::Null, large]).unwrap_err();
    assert_eq!(err.code, "invalid_output");
    assert_eq!(events.bytes, before);
    assert_eq!(events.drain(), vec![first]);
    assert_eq!(events.bytes, 0);
}

#[test]
fn a_helper_that_ended_during_startup_is_not_a_missing_codex() {
    let ended = std::io::Error::other("contained helper exited during handshake");
    assert_eq!(spawn_error(ended).code, "agent_helper_stopped");
}

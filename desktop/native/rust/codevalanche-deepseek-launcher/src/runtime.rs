use crate::{native::NativeAgent, DeepseekProtocol, LaunchError, LaunchPlan};
use codevalanche_agent_process::{redaction::DiagnosticTail, ProcessEvent};
use serde_json::{json, Value};
use std::{
    io,
    time::{Duration, Instant},
};

/// Pollable ownership keeps the agent draining while a human decision is pending.
/// It imposes no prompt deadline; callers may supply handshake deadlines and Stop.
/// The agent is in process (`native`); the host logic is the one the hosted
/// JavaScript child had.
pub struct HostedHarness {
    process: NativeAgent,
    protocol: DeepseekProtocol,
    stderr: DiagnosticTail,
    stderr_bytes: Vec<u8>,
    closed: bool,
}
impl HostedHarness {
    pub fn spawn(plan: LaunchPlan, run_id: Option<&str>) -> Result<Self, LaunchError> {
        Ok(Self::from_process(NativeAgent::start(plan.native), run_id))
    }
    /// The host's setup gate is honoured before the agent starts (it guards
    /// what a run may start, child or not); the runner is not needed: tool
    /// children run under the supervisor helper the plan names.
    pub fn spawn_with_helper_runner(
        plan: LaunchPlan,
        run_id: Option<&str>,
        _runner: std::sync::Arc<dyn codevalanche_agent_process::HelperRunner>,
        before_setup: codevalanche_agent_process::BeforeSetup,
    ) -> Result<Self, LaunchError> {
        let guard = before_setup().map_err(|error| {
            LaunchError::new("deepseek_harness_spawn_failed", error.to_string())
        })?;
        let harness = Self::from_process(NativeAgent::start(plan.native), run_id);
        drop(guard);
        Ok(harness)
    }
    fn from_process(process: NativeAgent, run_id: Option<&str>) -> Self {
        Self {
            process,
            protocol: DeepseekProtocol::new(run_id),
            stderr: DiagnosticTail::default(),
            stderr_bytes: Vec::new(),
            closed: false,
        }
    }
    fn send(&mut self, frame: &Value) -> Result<(), LaunchError> {
        let mut bytes = serde_json::to_vec(frame)
            .map_err(|error| LaunchError::new("deepseek_harness_failed", error.to_string()))?;
        bytes.push(b'\n');
        self.process.write(&bytes).map_err(|error| {
            LaunchError::new("deepseek_harness_stdin_unavailable", error.to_string())
        })
    }
    pub fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, LaunchError> {
        if self.closed {
            return Err(LaunchError::new(
                "deepseek_harness_child_exited",
                "The process is closed.",
            ));
        }
        let frame = match timeout {
            Some(duration) => self.protocol.request_with_timeout(method, params, duration),
            None => self.protocol.request(method, params),
        }
        .map_err(|error| LaunchError::new("deepseek_harness_failed", error.to_string()))?;
        let id = frame["id"].clone();
        if let Err(error) = self.send(&frame) {
            let _ = self.cancel();
            return Err(error);
        }
        Ok(id)
    }
    /// n10 NATIV / B2-stop3: the person's Stop is the session's own
    /// `session/cancel` (as in the CLI); the prompt then ends as cancelled
    /// and the agent, with what it started, stays.
    /// Sends the caller's `session/cancel` frame (it carries the Stop press id, P27).
    pub fn cancel_turn(&mut self, frame: &Value) -> Result<(), LaunchError> {
        if self.closed {
            return Ok(());
        }
        self.send(frame)
    }
    pub fn decide(&mut self, id: &Value, decision: &str) -> Result<(), LaunchError> {
        if self.closed {
            return Err(LaunchError::new(
                "deepseek_harness_child_exited",
                "The process is closed.",
            ));
        }
        let frame = self
            .protocol
            .decide(id, decision)
            .map_err(|code| LaunchError::new(&code, "The approval is no longer pending."))?;
        if let Err(error) = self.send(&frame) {
            let _ = self.cancel();
            return Err(error);
        }
        Ok(())
    }
    pub fn poll(&mut self, timeout: Duration) -> Result<Vec<Value>, LaunchError> {
        if self.closed {
            return Ok(Vec::new());
        }
        let mut events = self.protocol.expire(Instant::now());
        match self.process.recv_timeout(timeout) {
            Ok(event) => match self.accept(event) {
                Ok(accepted) => events.extend(accepted),
                Err(error) => {
                    self.protocol.fail(&error.code);
                    self.close()?;
                    return Err(error);
                }
            },
            Err(error) if error.kind() == io::ErrorKind::TimedOut => {}
            Err(error) => {
                events.extend(self.protocol.fail("deepseek_harness_child_failed"));
                events.push(json!({"kind":"transport_error","code":"deepseek_harness_child_failed","message":codevalanche_agent_process::redaction::diagnostic(&error.to_string())}));
                events.extend(self.close()?);
            }
        }
        Ok(events)
    }
    fn accept(&mut self, event: ProcessEvent) -> Result<Vec<Value>, LaunchError> {
        match event {
            ProcessEvent::Stdout(bytes) => self
                .protocol
                .feed(&bytes)
                .map_err(|error| LaunchError::new("deepseek_harness_failed", error.to_string())),
            ProcessEvent::Stderr(bytes) => {
                self.stderr_bytes.extend(bytes);
                let length = match std::str::from_utf8(&self.stderr_bytes) {
                    Ok(_) => self.stderr_bytes.len(),
                    Err(error) if error.error_len().is_none() => error.valid_up_to(),
                    Err(_) => self.stderr_bytes.len(),
                };
                let text = String::from_utf8_lossy(&self.stderr_bytes[..length]).into_owned();
                self.stderr_bytes.drain(..length);
                let safe = self.stderr.append(&text);
                Ok(if safe.is_empty() {
                    Vec::new()
                } else {
                    vec![json!({"kind":"stderr","text":safe})]
                })
            }
            ProcessEvent::Exit(code) => {
                let mut events = self.protocol.fail("deepseek_harness_child_exited");
                events.push(json!({"kind":"process_exit","code":code}));
                Ok(events)
            }
        }
    }
    pub fn cancel(&mut self) -> Result<Vec<Value>, LaunchError> {
        let mut events = self.protocol.fail("deepseek_harness_cancelled");
        events.extend(self.close()?);
        Ok(events)
    }
    /// Closure is confirmed by the shared process supervisor, including descendants.
    pub fn close(&mut self) -> Result<Vec<Value>, LaunchError> {
        if self.closed {
            return Ok(Vec::new());
        }
        let tail = self.process.stop_and_drain().map_err(|error| {
            LaunchError::new(
                "deepseek_harness_owned_cleanup_unconfirmed",
                error.to_string(),
            )
        })?;
        let mut events = Vec::new();
        for event in tail {
            // Terminal cancellation closes ingress before the remaining tail arrives.
            if let Ok(accepted) = self.accept(event) {
                events.extend(accepted);
            }
        }
        if !self.stderr_bytes.is_empty() {
            let text = String::from_utf8_lossy(&self.stderr_bytes).into_owned();
            self.stderr_bytes.clear();
            let safe = self.stderr.append(&text);
            if !safe.is_empty() {
                events.push(json!({"kind":"stderr","text":safe}));
            }
        }
        let safe = self.stderr.finish();
        if !safe.is_empty() {
            events.push(json!({"kind":"stderr","text":safe}));
        }
        self.closed = self.process.closure_confirmed();
        if !self.closed {
            return Err(LaunchError::new(
                "deepseek_harness_owned_cleanup_unconfirmed",
                "The supervisor did not confirm closure.",
            ));
        }
        Ok(events)
    }
    pub fn closure_confirmed(&self) -> bool {
        self.closed
    }
    pub fn assistant_text(&self) -> &str {
        self.protocol.assistant_text()
    }
    pub fn permission_count(&self) -> usize {
        self.protocol.permission_count()
    }
}

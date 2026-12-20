use crate::Collector;
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnLaunch {
    pub helper: PathBuf,
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// Complete caller-approved environment; never merged with the parent's environment.
    pub env: BTreeMap<String, String>,
    pub prompt: String,
    #[serde(default)]
    pub options: Value,
    /// Idle deadline reset by stdout/stderr. No deadline by default.
    pub timeout_ms: Option<u64>,
    /// Absolute cap for explicitly bounded turns; ordinary turns leave it absent.
    pub max_duration_ms: Option<u64>,
    #[serde(default)]
    pub raw_stdin: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnOutput {
    pub stdout: String,
    pub stderr: String,
    pub projection: Value,
    pub exit_code: i32,
    pub closure_confirmed: bool,
    pub control_frames: Vec<Value>,
    pub stopped: bool,
    pub projection_input: Vec<Value>,
}

#[derive(Default)]
struct Utf8Decoder {
    pending: Vec<u8>,
}
impl Utf8Decoder {
    fn push(&mut self, bytes: &[u8], finish: bool) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        out.push_str(std::str::from_utf8(&self.pending[..valid]).unwrap_or(""));
                        self.pending.drain(..valid);
                    }
                    if let Some(length) = error.error_len() {
                        out.push('\u{fffd}');
                        self.pending.drain(..length);
                    } else {
                        if finish && !self.pending.is_empty() {
                            out.push('\u{fffd}');
                            self.pending.clear()
                        }
                        break;
                    }
                }
            }
        }
        out
    }
}

/// Runs one native stream-json turn inside the shared supervisor's owned job.
/// `control` supplies the caller's answer to a native control request; this library
/// does not infer an approval. `emit` receives each projected event before waiting again.
pub fn run_turn(
    mut launch: TurnLaunch,
    cancel: &AtomicBool,
    mut control: impl FnMut(&Value) -> Option<Value>,
    mut emit: impl FnMut(&Value),
) -> io::Result<TurnOutput> {
    let mut process = AgentProcess::spawn(Launch {
        helper: launch.helper,
        executable: launch.executable,
        args: launch.args,
        cwd: launch.cwd,
        env: launch.env,
    })?;
    let input = if launch.raw_stdin {
        launch.prompt
    } else {
        format!(
            "{}\n",
            json!({"type":"user","message":{"role":"user","content":launch.prompt}})
        )
    };
    process.write(input.as_bytes())?;
    let mut collector = Collector::new(std::mem::take(&mut launch.options));
    let start = Instant::now();
    let mut last_activity = start;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut out_decoder = Utf8Decoder::default();
    let mut err_decoder = Utf8Decoder::default();
    let mut line_buffer = String::new();
    let mut frames = Vec::new();
    let mut projection_input = Vec::new();
    let mut sent = 0;
    let mut closed = false;
    let mut stopped = false;
    let mut terminal_at: Option<Instant> = None;
    let mut stopped_tail = Vec::new();
    let exit_code = loop {
        let timed_out = launch.timeout_ms.is_some_and(|ms| {
            terminal_at.is_none() && last_activity.elapsed() >= Duration::from_millis(ms)
        }) || launch
            .max_duration_ms
            .is_some_and(|ms| start.elapsed() >= Duration::from_millis(ms));
        if collector.has_fatal_projection() || cancel.load(Ordering::Acquire) || timed_out {
            stopped_tail = process.stop_and_drain()?;
            stopped = true;
            break if collector.has_terminal_outcome() {
                0
            } else {
                1
            };
        }
        if terminal_at.is_some_and(|at| at.elapsed() >= Duration::from_secs(2)) {
            stopped_tail = process.stop_and_drain()?;
            break 0;
        }
        match process.recv_timeout(Duration::from_millis(20)) {
            Ok(ProcessEvent::Stdout(bytes)) => {
                last_activity = Instant::now();
                stdout.extend_from_slice(&bytes);
                line_buffer.push_str(&out_decoder.push(&bytes, false));
                while let Some(pos) = line_buffer.find('\n') {
                    let rest = line_buffer.split_off(pos + 1);
                    let line = std::mem::replace(&mut line_buffer, rest);
                    let mut consumed = false;
                    if let Ok(frame) = serde_json::from_str::<Value>(line.trim()) {
                        if frame["type"] == "control_request"
                            || frame["type"] == "control_cancel_request"
                        {
                            consumed = true;
                            if !collector.has_fatal_projection() {
                                if let Some(answer) = control(&frame) {
                                    let mut wire = answer.to_string();
                                    wire.push('\n');
                                    process.write(wire.as_bytes())?
                                }
                                frames.push(frame)
                            }
                        }
                    }
                    if !consumed {
                        projection_input.push(json!({"stdout":line}));
                        collector.ingest_stdout(&line)
                    }
                }
                if collector.has_terminal_outcome() && !closed {
                    process.close_stdin()?;
                    closed = true;
                    terminal_at = Some(Instant::now());
                }
            }
            Ok(ProcessEvent::Stderr(bytes)) => {
                last_activity = Instant::now();
                stderr.extend_from_slice(&bytes);
                let chunk = err_decoder.push(&bytes, false);
                projection_input.push(json!({"stderr":chunk}));
                collector.ingest_stderr(&chunk);
            }
            Ok(ProcessEvent::Exit(code)) => break code,
            Err(error) if error.kind() == io::ErrorKind::TimedOut => {}
            Err(error) => {
                let _ = process.stop();
                return Err(error);
            }
        }
        if collector.poll_delta_window() {
            projection_input.push(json!({"timer":true}));
        }
        for event in collector.events.iter().skip(sent) {
            emit(event)
        }
        sent = collector.events.len();
    };
    stopped_tail.extend(process.stop_and_drain()?);
    for event in stopped_tail {
        match event {
            ProcessEvent::Stdout(bytes) => {
                stdout.extend_from_slice(&bytes);
                line_buffer.push_str(&out_decoder.push(&bytes, false));
                while let Some(pos) = line_buffer.find('\n') {
                    let rest = line_buffer.split_off(pos + 1);
                    let line = std::mem::replace(&mut line_buffer, rest);
                    let frame = serde_json::from_str::<Value>(line.trim()).ok();
                    if let Some(frame) = frame.filter(|f| {
                        f["type"] == "control_request" || f["type"] == "control_cancel_request"
                    }) {
                        frames.push(frame)
                    } else {
                        projection_input.push(json!({"stdout":line}));
                        collector.ingest_stdout(&line)
                    }
                }
            }
            ProcessEvent::Stderr(bytes) => {
                stderr.extend_from_slice(&bytes);
                let chunk = err_decoder.push(&bytes, false);
                projection_input.push(json!({"stderr":chunk}));
                collector.ingest_stderr(&chunk)
            }
            ProcessEvent::Exit(_) => {}
        }
    }
    line_buffer.push_str(&out_decoder.push(&[], true));
    if !line_buffer.is_empty() {
        projection_input.push(json!({"stdout":line_buffer}));
        collector.ingest_stdout(&line_buffer)
    }
    let remaining = err_decoder.push(&[], true);
    if !remaining.is_empty() {
        collector.ingest_stderr(&remaining)
    }
    collector.finalize();
    for event in collector.events.iter().skip(sent) {
        emit(event)
    }
    Ok(TurnOutput {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        projection: collector.snapshot(),
        exit_code,
        closure_confirmed: process.closure_confirmed(),
        control_frames: frames,
        stopped,
        projection_input,
    })
}

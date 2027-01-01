//! Qualified headless Gemini stream-json composition over the existing owned
//! AgentProcess. A turn with the app's own tools goes over the CLI's ACP mode
//! (`acp`), told as the same lines.
mod acp;
mod collector;
use super::{controls::*, *};
use crate::{AgentError, AgentResult};
use codevalanche_agent_process::{AgentProcess, ProcessEvent};
pub use acp::AcpTurn;
use collector::WireProjection;
pub use collector::{project_wire_line, read_usage, Collector};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{atomic::Ordering, mpsc},
    time::{Duration, Instant},
};
/// What the CLI says when the conversation to continue is not there; over ACP it comes without the part before the colon.
const NO_SESSION: [&str; 2] = [
    "Error resuming session: Invalid session identifier",
    "Error resuming session: No previous sessions found",
];
pub struct GeminiRun {
    pub helper: PathBuf,
    pub args: Vec<String>,
    pub prompt: String,
    pub run_id: String,
    pub selected_model: String,
    pub resume_session_id: Option<String>,
    pub known_secrets: Vec<String>,
    /// Only native prepared settings (e.g. the real MCP owner's private config).
    pub environment_overlay: BTreeMap<String, String>,
    pub mcp: Option<super::mcp::McpOwner>,
    /// The turn goes over ACP, which takes `mcp` when its session opens.
    pub acp: Option<AcpTurn>,
    /// The run's Gemini copies of its files: removed when the run ends (dropped with this plan).
    pub attachments: Option<crate::runtime::native_plans::GeminiAttachmentsFolder>,
}
fn fail(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
pub fn valid_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                *b == b'-'
            } else {
                b.is_ascii_digit() || matches!(b, b'a'..=b'f')
            }
        })
        && matches!(bytes[14], b'1'..=b'8')
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
}
pub fn build_args(input: &Value) -> AgentResult<Vec<String>> {
    let model = input["model"].as_str().unwrap_or("");
    let resume = input.get("resumeSessionId").filter(|v| !v.is_null());
    if resume.is_some_and(|v| !v.as_str().is_some_and(valid_session_id)) {
        return Err(fail("gemini_cli_session_id_invalid"));
    }
    let permission = input["approvalMode"].as_str();
    if let Some(mode) = permission {
        if mode.is_empty()
            || mode.len() > 64
            || !mode.bytes().next().unwrap().is_ascii_alphanumeric()
            || !mode
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(fail("gemini_cli_approval_mode_invalid"));
        }
    }
    let directories = input["includeDirectories"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    for dir in &directories {
        if !dir.as_str().is_some_and(|s| {
            !s.is_empty() && !s.contains(',') && s.trim() == s && !s.starts_with('-')
        }) {
            return Err(fail("gemini_cli_include_directory_unrepresentable"));
        }
    }
    let acp = input["acp"] == true;
    let mut args: Vec<String> = if acp { vec!["--acp".into()] } else { vec!["--output-format".into(), "stream-json".into()] };
    let bare = model
        .trim()
        .split_once(':')
        .map(|(_, bare)| bare)
        .unwrap_or(model.trim());
    if !model.trim().is_empty() && !bare.eq_ignore_ascii_case("codevalanche-harness-default") {
        args.extend(["--model".into(), model.into()]);
    }
    if let Some(mode) = permission {
        args.extend(["--approval-mode".into(), mode.into()]);
    }
    // Over ACP the session to continue is named on the wire.
    if let Some(resume) = resume.filter(|_| !acp) {
        args.extend(["--resume".into(), resume.as_str().unwrap().into()]);
    }
    for dir in directories {
        args.extend(["--include-directories".into(), dir.as_str().unwrap().into()]);
    }
    if input["promptViaStdin"] != true && !acp {
        args.extend([
            "--prompt".into(),
            input["prompt"].as_str().unwrap_or("").into(),
        ]);
    }
    Ok(args)
}
#[derive(Default)]
struct Utf8 {
    pending: Vec<u8>,
}
impl Utf8 {
    fn push(&mut self, bytes: &[u8], eof: bool) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        let mut used = 0;
        while used < self.pending.len() {
            match std::str::from_utf8(&self.pending[used..]) {
                Ok(text) => {
                    out.push_str(text);
                    used = self.pending.len();
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.pending[used..used + valid]).unwrap());
                    used += valid;
                    if let Some(length) = error.error_len() {
                        out.push('\u{fffd}');
                        used += length;
                    } else if eof {
                        out.push('\u{fffd}');
                        used = self.pending.len();
                    } else {
                        break;
                    }
                }
            }
        }
        self.pending.drain(..used);
        out
    }
}
struct Stream {
    collector: Collector,
    diagnostics: Collector,
    wire: WireProjection,
    stdout: Utf8,
    stderr: Utf8,
    stderr_tail: String,
    stderr_diagnostic: codevalanche_agent_process::redaction::DiagnosticTail,
    known: Vec<String>,
    private_delta: codevalanche_agent_process::known_text::KnownTextStream,
    /// The answer as it is shown, chunk by chunk, with no key in it.
    shown: codevalanche_agent_process::redaction::AnswerStream,
    private_wire: codevalanche_agent_process::known_text::KnownDataStream,
    run_id: String,
    resume: Option<String>,
    observed: Option<String>,
}
impl Stream {
    fn new(config: &GeminiRun) -> Self {
        Self {
            collector: Collector::new(false),
            diagnostics: Collector::new(true),
            wire: WireProjection::default(),
            stdout: Utf8::default(),
            stderr: Utf8::default(),
            stderr_tail: String::new(),
            stderr_diagnostic: Default::default(),
            known: config.known_secrets.clone(),
            private_delta: codevalanche_agent_process::known_text::KnownTextStream::new(config.known_secrets.clone()),
            shown: Default::default(),
            private_wire: codevalanche_agent_process::known_text::KnownDataStream::new(config.known_secrets.clone()),
            run_id: config.run_id.clone(),
            resume: config.resume_session_id.clone(),
            observed: None,
        }
    }
    fn identity(&mut self, resources: &ActorResources, inbox: &ActorInbox) -> Result<(), String> {
        let snapshot = self.collector.snapshot();
        let Some(session) = snapshot["sessionId"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        if !valid_session_id(session)
            || self
                .resume
                .as_deref()
                .is_some_and(|expected| expected != session)
        {
            return Err("gemini_cli_session_resume_identity_mismatch".into());
        }
        if self.observed.as_deref() != Some(session) {
            let identity = NativeIdentity::Gemini {
                session_id: session.into(),
            };
            resources
                .sink
                .result(ActorResult {
                    identity: Some(identity.clone()),
                    answer: String::new(),
                    outcome: ActorOutcome::Observed,
                    usage: None,
                    context: Some(json!({"executedModel":snapshot["executedModel"]})),
                })
                .map_err(|_| "gemini_cli_session_store_failed")?;
            inbox.set_identity(identity);
            self.observed = Some(session.into());
        }
        Ok(())
    }
    fn say(&self, text: &str, resources: &ActorResources) -> Result<(), String> {
        resources.sink.commit(json!({"kind":"stdout","text":format!("{}\n",json!({"format":"codevalanche.assistant_delta.v1","source":"gemini_cli","itemId":self.run_id,"text":text,"done":false}))})).map_err(|e|e.code)
    }
    fn stdout_text(
        &mut self,
        raw: &str,
        resources: &ActorResources,
        inbox: &ActorInbox,
    ) -> Result<(), String> {
        self.diagnostics.push(raw);
        self.collector.push(raw);
        // Whose session answers is known before any of its words is shown.
        self.identity(resources, inbox)?;
        for delta in self.collector.take_deltas() {
            let delta=self.private_delta.push(&delta,false);
            let delta=self.shown.push(&delta);
            if delta.is_empty(){continue}
            self.say(&delta,resources)?;
        }
        if self.collector.take_tool_began() {
            // What was written before the tool is shown before it.
            let rest=self.shown.flush();
            if !rest.is_empty(){self.say(&rest,resources)?;}
        }
        inbox.completed_answer.store(
            self.collector.snapshot()["resultStatus"] == "success",
            Ordering::Release,
        );
        // n10 G3b privacy: the public line gets the same redaction as before
        // G3b (known values masked before the diagnostic step), then the
        // stream masks values split across frames. Parsing used `raw` above.
        let visible = self.wire.push(raw, &self.known);
        let visible = self.project_wire(&visible);
        if !visible.is_empty() {
            resources
                .sink
                .commit(json!({"kind":"stdout","text":visible}))
                .map_err(|e| e.code)?;
        }
        Ok(())
    }
    fn project_wire(&mut self, lines: &str) -> String {
        let mut shown = String::new();
        for line in lines.split_inclusive('\n') {
            if let Ok(frame) = serde_json::from_str::<Value>(line) {
                shown.push_str(&self.private_wire.project(&frame).to_string());
                if line.ends_with('\n') { shown.push('\n') }
            } else { shown.push_str(&codevalanche_agent_process::known_text::complete(line, &self.known)) }
        }
        shown
    }
    fn stderr_text(&mut self, text: &str, resources: &ActorResources) -> Result<(), String> {
        let safe = self.stderr_diagnostic.append(text);
        self.publish_stderr(safe, resources)
    }
    fn publish_stderr(&mut self, safe: String, resources: &ActorResources) -> Result<(), String> {
        if safe.is_empty() {
            return Ok(());
        }
        let safe = codevalanche_agent_process::redaction::owner(&safe, &self.known);
        self.stderr_tail.push_str(&safe);
        let units = self.stderr_tail.encode_utf16().collect::<Vec<_>>();
        if units.len() > 8000 {
            self.stderr_tail = String::from_utf16_lossy(&units[units.len() - 8000..]);
        }
        resources
            .sink
            .commit(json!({"kind":"stderr","text":safe}))
            .map_err(|e| e.code)
    }
    fn event(
        &mut self,
        event: ProcessEvent,
        resources: &ActorResources,
        inbox: &ActorInbox,
    ) -> Result<Option<i32>, String> {
        match event {
            ProcessEvent::Stdout(bytes) => {
                let raw = self.stdout.push(&bytes, false);
                self.stdout_text(&raw, resources, inbox)?;
            }
            ProcessEvent::Stderr(bytes) => {
                let text = self.stderr.push(&bytes, false);
                self.stderr_text(&text, resources)?;
            }
            ProcessEvent::Exit(code) => return Ok(Some(code)),
        }
        Ok(None)
    }
    fn finish(&mut self, resources: &ActorResources, inbox: &ActorInbox) -> Result<Value, String> {
        let raw = self.stdout.push(&[], true);
        self.stdout_text(&raw, resources, inbox)?;
        let visible = self.wire.end(&self.known);
        let visible = self.project_wire(&visible);
        if !visible.is_empty() {
            resources
                .sink
                .commit(json!({"kind":"stdout","text":visible}))
                .map_err(|e| e.code)?;
        }
        let stderr = self.stderr.push(&[], true);
        self.stderr_text(&stderr, resources)?;
        let final_stderr = self.stderr_diagnostic.finish();
        self.publish_stderr(final_stderr, resources)?;
        self.collector.end();
        self.diagnostics.end();
        for delta in self.collector.take_deltas() {
            let delta=self.private_delta.push(&delta,false);
            let delta=self.shown.push(&delta);
            if delta.is_empty(){continue}
            self.say(&delta,resources)?;
        }
        let tail=self.private_delta.push("",true);
        let tail=self.shown.push(&tail)+&self.shown.flush();
        if !tail.is_empty(){resources.sink.commit(json!({"kind":"stdout","text":format!("{}\n",json!({"format":"codevalanche.assistant_delta.v1","source":"gemini_cli","itemId":self.run_id,"text":tail,"done":true}))})).map_err(|e|e.code)?;}
        self.identity(resources, inbox)?;
        let mut snapshot = self.collector.snapshot();
        if snapshot["resultStatus"] == "success" {
            resources.sink.turn_input_accepted(&[snapshot["sessionId"].as_str().unwrap_or(""), &self.run_id]).map_err(|e| e.code)?;
        }
        inbox
            .completed_answer
            .store(snapshot["resultStatus"] == "success", Ordering::Release);
        let diagnostics = self.diagnostics.snapshot();
        for field in ["errors", "warnings"] {
            snapshot[field] = json!(diagnostics[field]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|message| collector::known_diagnostic_text(message, &self.known))
                .collect::<Vec<_>>());
        }
        snapshot["resultError"] = diagnostics["resultError"].clone();
        if let Some(message) = snapshot["resultError"]["message"].as_str() {
            snapshot["resultError"]["message"] =
                json!(collector::known_diagnostic_text(message, &self.known));
        }
        if let Some(kind) = snapshot["resultError"]["type"].as_str() {
            snapshot["resultError"]["type"] =
                json!(collector::known_only(kind, &self.known));
        }
        if snapshot["eventCount"].as_u64().unwrap_or(0) > 0 {
            let summary = json!({"harnessId":"gemini-cli","sessionId":snapshot["sessionId"],"executedModel":snapshot["executedModel"],"events":snapshot["eventCount"],"unparsedLines":snapshot["unparsedLines"],"toolActivity":snapshot["toolActivity"],"toolActivityTruncated":snapshot["toolActivityTruncated"],"assistantMessageTruncated":snapshot["assistantMessageTruncated"],"warnings":snapshot["warnings"],"errors":snapshot["errors"],"resultStatus":snapshot["resultStatus"],"usage":snapshot["usage"]});
            resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"summary","content":summary.to_string()}})).map_err(|e|e.code)?;
        }
        if snapshot["assistantMessageTruncated"] == true {
            resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"summary","content":"Gemini CLI's answer exceeded the display limit and was truncated; the displayed answer is incomplete."}})).map_err(|e|e.code)?;
        }
        Ok(snapshot)
    }
}
/// E3/4: the failure code of a turn the provider had no capacity for, after
/// this actor's retry policy (its one owner) gave up.
pub const CAPACITY_UNAVAILABLE: &str = "gemini_cli_capacity_unavailable";
/// E3/4: the one retry policy for a Gemini turn the provider had no capacity
/// for. The actor alone owns it: the same turn starts again on the same model
/// (the CLI arguments do not change), each attempt is recorded, Stop ends the
/// wait, and a turn that still meets no capacity fails with
/// [`CAPACITY_UNAVAILABLE`], which the coordinator does not start again.
#[derive(Clone, Debug)]
pub struct CapacityRetry {
    /// Attempts in all, the first one included.
    pub max_attempts: u32,
    /// The wait after attempt `n` is `delays[n - 1]` (the last one repeats).
    pub delays: Vec<Duration>,
}
impl Default for CapacityRetry {
    fn default() -> Self {
        Self {
            max_attempts: 4,
            delays: vec![Duration::from_secs(1), Duration::from_secs(2), Duration::from_secs(4)],
        }
    }
}
impl CapacityRetry {
    fn delay_after(&self, attempt: u32) -> Duration {
        let index = (attempt as usize).saturating_sub(1).min(self.delays.len().saturating_sub(1));
        self.delays.get(index).copied().unwrap_or_default()
    }
}
/// E3/4: the provider's structured reason when a turn ended because the model
/// had no capacity (overloaded, `MODEL_CAPACITY_EXHAUSTED`, a 429
/// `RESOURCE_EXHAUSTED` that is not a usage quota). Read from the CLI's
/// terminal error and its diagnostics; `None` for any other failure.
pub fn capacity_reason(snapshot: &Value, stderr: &str) -> Option<&'static str> {
    let mut texts = vec![
        snapshot["resultError"]["type"].as_str().unwrap_or("").to_owned(),
        snapshot["resultError"]["message"].as_str().unwrap_or("").to_owned(),
        stderr.to_owned(),
    ];
    texts.extend(snapshot["errors"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned));
    let all = texts.join("\n");
    let lower = all.to_ascii_lowercase();
    // "You have exhausted your capacity on this model. Your quota will reset
    // after 17h35m": a spent limit, which starting again cannot help.
    if crate::runtime::agent_failure::names_a_usage_limit(&all) {
        return None;
    }
    if all.contains("MODEL_CAPACITY_EXCEEDED") || lower.contains("capacity exceeded") {
        return Some("MODEL_CAPACITY_EXCEEDED");
    }
    if all.contains("MODEL_CAPACITY_EXHAUSTED")
        || lower.contains("no capacity available")
        || lower.contains("exhausted your capacity")
    {
        return Some("MODEL_CAPACITY_EXHAUSTED");
    }
    if lower.contains("overloaded") {
        return Some("MODEL_OVERLOADED");
    }
    // A 429 that names a usage quota is a limit that resets with time, not
    // missing capacity: starting it again would not help.
    let status_429 = regex::Regex::new(r"(?i)(?:status|code|error|http)\W{0,4}429\b|\b429 too many requests").ok().is_some_and(|r| r.is_match(&all));
    if (all.contains("RESOURCE_EXHAUSTED") || status_429) && !lower.contains("quota") {
        return Some("RESOURCE_EXHAUSTED");
    }
    None
}
fn write_frame(process: &mut AgentProcess, frame: &Value) -> Result<(), String> {
    process.write(format!("{frame}\n").as_bytes()).map_err(|_| "gemini_cli_input_write_failed".into())
}
fn answer_commands(inbox: &ActorInbox) {
    while let Ok(command) = inbox.commands.try_recv() {
        let response = match command.command {
            ControlCommand::Steer { .. } => ControlReply::Refused("gemini_cli_follow_up_unsupported".into()),
            ControlCommand::Respond { .. } => ControlReply::Refused("native_request_not_pending".into()),
            ControlCommand::ClaudeHandoff(_) => ControlReply::Refused("provider_handoff_unsupported".into()),
            _ => ControlReply::NextTurn,
        };
        let _ = command.reply.try_send(response);
    }
}
/// Waits `delay` before the next attempt; `true` when Stop (or closing the
/// agent) came first, so no further attempt starts.
fn wait_unless_stopped(inbox: &ActorInbox, delay: Duration) -> bool {
    let end = Instant::now() + delay;
    loop {
        if inbox.stop_requested() || inbox.retire_requested() {
            return true;
        }
        answer_commands(inbox);
        let now = Instant::now();
        if now >= end {
            return false;
        }
        std::thread::sleep((end - now).min(Duration::from_millis(10)));
    }
}
pub fn spawn(resources: ActorResources, config: GeminiRun, capacity: usize) -> RunningActor {
    spawn_with_capacity_retry(resources, config, capacity, CapacityRetry::default())
}
pub fn spawn_with_capacity_retry(
    resources: ActorResources,
    config: GeminiRun,
    capacity: usize,
    policy: CapacityRetry,
) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut closure = true;
        let result = (|| -> Result<(), String> {
            resources.assert_current().map_err(|e| e.code)?;
            let mut attempt: u32 = 1;
            let mut observed = None;
            let verdict = loop {
            let mut stream = Stream::new(&config);
            stream.observed = observed.take();
            // n10 NATIV / B2-stop3: an owned run's Stop ends only the CLI
            // (below), never its Job; closing the agent still does.
            let cli = start::prepare(&resources, &inbox, start::CliStart {
                args: &config.args,
                overlay: Some(&config.environment_overlay),
                helper: config.helper.clone(),
                stop: start::StopRule::OfTheCliWhenKept,
            })
            .map_err(|e| e.code)?;
            let owned = cli.kept;
            let mut ended_cli_at_stop = false;
            let mut process = cli.start_observing_exit(&resources, "gemini", &mut closure).map_err(|e| start::failure(&e, "gemini_cli_spawn_failed"))?;
            let mut exit_code = None;
            let mut child_exited = None;
            let mut dialogue = acp::Dialogue::new(&config);
            let mut running = (|| -> Result<(), String> {
                if let Some(dialogue) = &mut dialogue {
                    let frame = dialogue.begin()?;
                    write_frame(&mut process, &frame)?;
                } else {
                    // `managedGuard.send(() => child.stdin.end(prompt))`.
                    let _sending = resources.model.hold_prompt().map_err(|e| e.code)?;
                    process
                        .write(config.prompt.as_bytes())
                        .and_then(|_| process.close_stdin())
                        .map_err(|_| "gemini_cli_input_write_failed")?;
                }
                // A headless Gemini takes its prompt once and asks for nothing: from here
                // on there is only its answer. Over ACP it asks, and `now` checks first.
                let mut checks = super::idle_check::IdleCheck::default();
                loop {
                    if dialogue.as_mut().is_some_and(|dialogue| dialogue.timed_out()) {
                        return Err("gemini_cli_child_failed".into());
                    }
                    if owned && inbox.stop_requested() && !inbox.retire_requested() {
                        // As Ctrl+C in the terminal: the CLI ends, what it
                        // started stays until the agent is closed.
                        let exited_before_stop = process.child_exit_code().is_some();
                        let ended = super::owned_idle::end_cli_only(&mut process, Duration::from_secs(5), |event| match (event, &mut dialogue) {
                            (ProcessEvent::Stdout(bytes), Some(dialogue)) => dialogue.feed(&bytes).and_then(|step| stream.stdout_text(&step.lines, &resources, &inbox)),
                            (event, _) => stream.event(event, &resources, &inbox).map(|_| ()),
                        });
                        if let Some(trace) = inbox.stop_trace() {
                            trace.provider("gemini", "end_cli", match ended {
                                _ if exited_before_stop => "already_exited",
                                Ok(true) => "exit_observed",
                                _ => "exit_unconfirmed",
                            });
                        }
                        ended_cli_at_stop = ended?;
                        break;
                    }
                    if inbox.stop_requested() || inbox.retire_requested() {
                        break;
                    }
                    checks.open_turn(&resources)?;
                    answer_commands(&inbox);
                    if process.child_exit_code().is_some() {
                        if owned && stream.collector.snapshot()["resultStatus"] == "success" {
                            exit_code = process.child_exit_code();
                            break;
                        }
                        let observed = child_exited.get_or_insert_with(Instant::now);
                        if observed.elapsed() >= Duration::from_secs(2) {
                            return Err("gemini_cli_stdio_drain_timeout".into());
                        }
                    }
                    match process.recv_timeout(Duration::from_millis(10)) {
                        Ok(ProcessEvent::Stdout(bytes)) if dialogue.is_some() => {
                            let Some(dialogue) = &mut dialogue else { continue };
                            let step = dialogue.feed(&bytes)?;
                            if !step.frames.is_empty() || step.prompt.is_some() {
                                checks.now(&resources)?;
                            }
                            for frame in &step.frames {
                                write_frame(&mut process, frame)?;
                            }
                            stream.stdout_text(&step.lines, &resources, &inbox)?;
                            if let Some(prompt) = &step.prompt {
                                let _sending = resources.model.hold_prompt().map_err(|e| e.code)?;
                                write_frame(&mut process, prompt)?;
                            }
                            if dialogue.ended {
                                // Over ACP the CLI waits for another prompt;
                                // the headless one ends here, and so does it.
                                if owned {
                                    super::owned_idle::end_cli_only(&mut process, Duration::from_secs(5), |event| match event {
                                        ProcessEvent::Stdout(_) => Ok(()),
                                        event => stream.event(event, &resources, &inbox).map(|_| ()),
                                    })?;
                                }
                                exit_code = Some(0);
                                break;
                            }
                        }
                        Ok(event) => {
                            if let Some(code) = stream.event(event, &resources, &inbox)? {
                                exit_code = Some(code);
                                break;
                            }
                            if owned && stream.collector.snapshot()["resultStatus"] == "success" {
                                exit_code = process.child_exit_code();
                                break;
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {}
                        Err(_) if inbox.stop_requested() || inbox.retire_requested() => break,
                        Err(_) => return Err("gemini_cli_child_failed".into()),
                    }
                }
                Ok(())
            })();
            let context = |snapshot: &Value, capacity: Option<&str>| {
                json!({"executedModel":snapshot["executedModel"],"selectedModel":config.selected_model,"toolCalls":snapshot["toolActivity"].as_array().map(Vec::len).unwrap_or(0),"warnings":snapshot["warnings"],"assistantMessageTruncated":snapshot["assistantMessageTruncated"],"attempt":attempt,"capacityReason":capacity})
            };
            if owned && running.is_ok() && stream.collector.snapshot()["resultStatus"] == "success"
                && stream.observed.is_some() && exit_code.is_none_or(|code| code == 0)
            {
                match stream.finish(&resources, &inbox) {
                    Ok(snapshot) => {
                        running = super::owned_idle::hold(&resources, &inbox, &mut process, ActorResult {
                            identity: inbox.identity(),
                            answer: codevalanche_agent_process::redaction::owner(snapshot["assistantMessage"].as_str().unwrap_or(""), &stream.known),
                            outcome: ActorOutcome::Completed,
                            usage: snapshot.get("usage").filter(|v| !v.is_null()).cloned(),
                            context: Some(context(&snapshot, None)),
                        });
                    }
                    Err(error) => running = Err(error),
                }
            } else if ended_cli_at_stop && running.is_ok() && !inbox.retire_requested() {
                let snapshot = stream.collector.snapshot();
                running = super::owned_idle::hold(&resources, &inbox, &mut process, ActorResult {
                    identity: inbox.identity(),
                    answer: codevalanche_agent_process::redaction::owner(snapshot["assistantMessage"].as_str().unwrap_or(""), &stream.known),
                    outcome: ActorOutcome::Stopped,
                    usage: snapshot.get("usage").filter(|v| !v.is_null()).cloned(),
                    context: None,
                });
            }
            let tail = process
                .stop_and_drain()
                .map_err(|_| "gemini_cli_process_tree_termination_failed")?;
            closure = process.closure_confirmed();
            let mut tail_failure = None;
            for event in tail {
                if dialogue.is_some() && matches!(event, ProcessEvent::Stdout(_)) {
                    continue; // The protocol, not the turn's own lines.
                }
                match stream.event(event, &resources, &inbox) {
                    // A CLI this actor ended after its answer has no code of its own.
                    Ok(Some(_)) if dialogue.as_ref().is_some_and(|dialogue| dialogue.ended) => {}
                    Ok(Some(code)) => exit_code = Some(code),
                    Ok(None) => {}
                    Err(error) => {
                        tail_failure.get_or_insert(error);
                    }
                }
            }
            let snapshot = match stream.finish(&resources, &inbox) {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    tail_failure.get_or_insert(error);
                    stream.collector.snapshot()
                }
            };
            let mut verdict = running.and_then(|_| tail_failure.map_or(Ok(()), Err));
            let mut stopped = inbox.stop_requested() || inbox.retire_requested();
            let answered_stop = inbox.answered_at_stop() && snapshot["resultStatus"] == "success";
            // E3/4: the provider's structured reason, kept to the coordinator.
            let capacity = (!stopped && !answered_stop && snapshot["resultStatus"] != "success")
                .then(|| capacity_reason(&snapshot, &stream.stderr_tail))
                .flatten();
            if verdict.is_ok() {
                verdict = if stopped && !answered_stop {
                    Err("gemini_cli_cancelled".into())
                } else if capacity.is_some() {
                    Err(CAPACITY_UNAVAILABLE.into())
                } else if dialogue.as_ref().is_some_and(|dialogue| dialogue.session_missing) {
                    Err("gemini_cli_session_not_found".into())
                } else if !answered_stop && exit_code != Some(0) {
                    if config.resume_session_id.is_some()
                        && snapshot["sessionId"].is_null()
                        && stream.stderr_tail.lines().any(|line| {
                            let line = line.trim();
                            NO_SESSION.iter().any(|said| line.starts_with(said))
                        })
                    {
                        Err("gemini_cli_session_not_found".into())
                    } else {
                        Err("gemini_cli_nonzero_exit".into())
                    }
                } else if snapshot["resultStatus"] == "error" {
                    Err("gemini_cli_turn_failed".into())
                } else if snapshot["resultStatus"] != "success" {
                    Err("gemini_cli_terminal_result_missing".into())
                } else if stream.observed.is_none() {
                    Err("gemini_cli_session_identity_missing".into())
                } else {
                    Ok(())
                };
            }
            // E3/4: a capacity answer that left no effect (no answer text, no
            // tool) is started again by this policy alone, on the same model.
            let effect_free = snapshot["assistantMessage"].as_str().is_none_or(str::is_empty)
                && snapshot["toolActivity"].as_array().is_none_or(Vec::is_empty);
            if let (Some(reason), true) = (capacity, verdict.as_ref().err().map(String::as_str) == Some(CAPACITY_UNAVAILABLE)) {
                if effect_free && closure && attempt < policy.max_attempts {
                    let delay = policy.delay_after(attempt);
                    let frame = json!({"format":"codevalanche.harness_transport_error.v1","source":"gemini_cli","retryable":true,"attempt":attempt,"status":null,"code":reason,"reason":reason,"maxAttempts":policy.max_attempts,"retryDelayMs":delay.as_millis() as u64,"provider":null});
                    resources.sink.commit(json!({"kind":"stdout","text":format!("{frame}\n")})).map_err(|e| e.code)?;
                    if wait_unless_stopped(&inbox, delay) {
                        stopped = true;
                        verdict = Err("gemini_cli_cancelled".into());
                    } else {
                        observed = stream.observed.take();
                        attempt += 1;
                        continue;
                    }
                }
            }
            if verdict.as_ref().err().is_some_and(|code| crate::runtime::agent_failure::is_reported(code)) {
                let error = &snapshot["resultError"];
                let error = if error["message"].is_string() { error } else { snapshot["errors"].as_array().and_then(|all| all.last()).unwrap_or(error) };
                let said = crate::runtime::agent_failure::words(error).unwrap_or_default();
                crate::runtime::agent_failure::tell(&*resources.sink, &json!(codevalanche_agent_process::redaction::owner(&said, &stream.known)));
            }
            let result = ActorResult {
                identity: inbox.identity(),
                answer: codevalanche_agent_process::redaction::owner(
                    snapshot["assistantMessage"].as_str().unwrap_or(""),
                    &stream.known,
                ),
                outcome: match &verdict {
                    Ok(_) => ActorOutcome::Completed,
                    Err(_) if stopped && !answered_stop => ActorOutcome::Stopped,
                    Err(failure) => ActorOutcome::Failed(failure.clone()),
                },
                usage: snapshot.get("usage").filter(|v| !v.is_null()).cloned(),
                context: Some(context(&snapshot, capacity)),
            };
            resources
                .sink
                .result(result)
                .map_err(|_| "gemini_cli_session_store_failed")?;
            break verdict;
            };
            drop(config.mcp);
            verdict
        })();
        inbox.closed();
        inbox.refuse_pending();
        let _ = done.send(ActorCompletion {
            closure_confirmed: closure,
            answered_at_stop: inbox.answered_at_stop(),
            failure: result.err(),
        });
    });
    RunningActor { handle, completion }
}

#[cfg(test)]
#[path = "gemini_g3b_tests.rs"]
mod g3b_tests;

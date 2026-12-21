//! Claude's own stdio control loop stays pollable while human decisions wait.
#[path = "claude_delete_guard.rs"]
mod delete_guard;
pub use super::claude_live_controls::LiveControls;
use super::{controls::*, *};
use codevalanche_agent_process::{AgentProcess, ProcessEvent};
use codevalanche_claude_adapter::{Collector, StreamAction, StreamFlow, TurnVerdict};
use delete_guard::{DeleteGuard, FULL_MODE};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    path::PathBuf,
    rc::Rc,
    sync::{atomic::Ordering, mpsc},
    time::{Duration, Instant},
};
/// The incumbent `createClaudeCliStreamFlow` for one provider execution. The
/// collector consults it at each native result and reports proven pickups to
/// it; a stdin write alone never counts as the model having taken a steer.
/// `canParkChild` is false: this actor keeps a child with live background
/// work through the collector's immediate hold release and its own park step,
/// which ends the turn at the same native result.
fn install_flow(collector: &mut Collector, started: Instant) -> Rc<RefCell<StreamFlow>> {
    let replay = collector.replays_user_messages();
    let flow = Rc::new(RefCell::new(StreamFlow::new(replay, false)));
    let policy = flow.clone();
    collector.set_turn_result_policy(move |state| -> TurnVerdict {
        policy
            .borrow_mut()
            .on_turn_result(state, started.elapsed().as_millis() as u64)
    });
    let pickups = flow.clone();
    collector.set_steer_pickup_handler(move |pickup| pickups.borrow_mut().on_steer_picked_up(&pickup));
    flow
}
pub(crate) fn is_result_pair(result: &Value, telemetry: &Value) -> bool {
    result["type"] == "evidence"
        && result["kind"] == "stream_json"
        && result["content"]["type"] == "result"
        && telemetry["type"] == "evidence"
        && telemetry["kind"] == "artifact"
        && telemetry["content"]["format"] == "codevalanche.claude_cli.run_telemetry.v1"
}

fn commit_events(
    snapshot: &Value,
    emitted: &mut usize,
    sink: &dyn ActorEventSink,
) -> Result<(), String> {
    let Some(events) = snapshot["events"].as_array() else { return Ok(()) };
    let mut pending = events.iter().skip(*emitted).peekable();
    while let Some(event) = pending.next() {
        // The collector already produced both records. Never wait for telemetry
        // or batch across a control. The final drain skips the durable prefix.
        if let Some(telemetry) = pending.next_if(|next| is_result_pair(event, next)) {
            let end = *emitted + 2;
            sink.commit_batch(vec![event.clone(), telemetry.clone()], &mut |n| *emitted += n)
                .map_err(|e| e.code)?;
            if *emitted != end {
                return Err("claude_result_commit_incomplete".into());
            }
        } else {
            sink.commit(event.clone()).map_err(|e| e.code)?;
            *emitted += 1;
        }
    }
    Ok(())
}
/// Applies the flow's side effects. A pickup record follows the answer text
/// written before it, exactly like the incumbent `emitStdout` hook.
fn apply_flow_actions(
    flow: &Rc<RefCell<StreamFlow>>,
    collector: &mut Collector,
    emitted: &mut usize,
    resources: &ActorResources,
    process: Option<&mut AgentProcess>,
    live_input_open: &mut bool,
) -> Result<(), String> {
    let actions = flow.borrow_mut().take_actions();
    let mut process = process;
    for action in actions {
        match action {
            StreamAction::CloseInput(turn_finished) => {
                *live_input_open = false;
                // EOF stops intake, not native generation; a finished turn keeps
                // stdin for a child this actor may still park.
                if !turn_finished {
                    if let Some(process) = process.as_deref_mut() {
                        let _ = process.close_stdin();
                    }
                }
            }
            StreamAction::ReplayAckMissing => collector.note_input_drained_after_missing_replay(),
            StreamAction::PickedUp(pickup) => {
                collector.flush_held();
                commit_events(&collector.snapshot(), emitted, resources.sink.as_ref())?;
                resources
                    .sink
                    .commit(json!({"kind":"steer_picked_up","pickup":pickup}))
                    .map_err(|e| e.code)?;
            }
        }
    }
    Ok(())
}
pub struct ClaudeRun {
    pub helper: PathBuf,
    pub launch_options: Value,
    pub collector_options: Value,
    pub initial_input: Value,
    pub accepts_effort: bool,
    pub mcp: Option<super::mcp::McpOwner>,
    pub parked: Option<super::parked::ParkedContext>,
    /// The person's plugins on this launch (`runtime::plugin_launch`): the
    /// servers it passed, and its per-run files, removed with the run's result.
    pub plugin: Option<crate::runtime::plugin_launch::PluginRun>,
}
/// Private compatibility fingerprint of launch settings that cannot be reapplied
/// by a retained handoff. Native identity and credential/command leases are
/// checked independently by the run owner.
#[derive(Clone, PartialEq, Eq)]
pub struct ClaudeReuseKey(Value);
impl ClaudeRun {
    pub fn reuse_key(&self) -> ClaudeReuseKey {
        let mut value = self.launch_options.clone();
        if let Some(object) = value.as_object_mut() {
            object.remove("resume");
            object.remove("mcpConfigPath");
            // `fingerprintClaudeCliSessionLaunch`: a per-run `--mcp-config`
            // path is not compared; the plugin launch's summary is.
            if let Some(extra) = object.get_mut("extraArgs").and_then(Value::as_array_mut) {
                let mut masked = Vec::with_capacity(extra.len());
                let mut skip = false;
                for arg in extra.drain(..) {
                    if skip {
                        skip = false;
                        continue;
                    }
                    skip = arg == "--mcp-config";
                    masked.push(arg);
                }
                *extra = masked;
            }
            object.insert("plugin".into(), self.plugin.as_ref().map(|p| p.reuse.clone()).unwrap_or(Value::Null));
        }
        ClaudeReuseKey(value)
    }
}
pub struct ClaudeHandoff {
    pub resources: ActorResources,
    pub authority: Box<dyn super::parked::RetainedHandoffAuthority>,
    pub initial_input: Value,
    pub collector_options: Value,
    pub accepts_effort: bool,
    pub mcp: Option<super::mcp::McpOwner>,
    pub parked: Option<super::parked::ParkedContext>,
}
fn write(process: &mut AgentProcess, frame: &Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(frame).map_err(|_| "claude_control_invalid")?;
    bytes.push(b'\n');
    process
        .write(&bytes)
        .map_err(|_| "claude_stdin_closed".into())
}
fn route_mcp(
    current: Option<&super::mcp::McpOwner>,
    retained: &[super::mcp::McpOwner],
    target: Option<&super::mcp::McpOwner>,
) {
    for owner in retained.iter().chain(current) {
        owner.route_to(target);
    }
}
fn hold_mcp(
    current: Option<&super::mcp::McpOwner>,
    retained: &[super::mcp::McpOwner],
    next: Option<&super::mcp::McpOwner>,
) {
    for owner in retained.iter().chain(current).chain(next) {
        owner.hold();
    }
}
fn background_task(task: &Value) -> Option<(String, Value)> {
    let id = task
        .get("task_id")
        .and_then(Value::as_str)
        .or_else(|| task.get("id").and_then(Value::as_str))
        .filter(|id| !id.is_empty())?;
    Some((
        id.into(),
        json!({"id":id,"description":task["description"],"taskType":task.get("taskType").or_else(||task.get("task_type")).unwrap_or(&Value::Null)}),
    ))
}

#[path = "claude_lines.rs"]
mod claude_lines;
#[path = "claude_stream.rs"]
mod claude_stream;
use claude_stream::ClaudeBytes;
struct FrameIngress<'a> {
    collector: &'a mut Collector,
    controls: &'a mut LiveControls,
    delete_guard: &'a DeleteGuard,
    resources: &'a ActorResources,
    inbox: &'a ActorInbox,
    pending: &'a mut BTreeMap<String, Value>,
    background: &'a mut BTreeMap<String, Value>,
    native_init: &'a mut Option<String>,
    parked_replay: &'a mut Vec<String>,
    /// The CLI still owes the tail of a turn the Stop interrupted (its
    /// cancelled tool result, "[Request interrupted…]" and its `result`). Those
    /// frames are that turn's: never replayed into, nor read as, the next one.
    /// It ends at that `result` or at the next init, whichever comes first.
    interrupted_tail: &'a mut bool,
    process: Option<&'a mut AgentProcess>,
    parked: bool,
    parked_context: Option<&'a super::parked::ParkedContext>,
    parked_session: &'a str,
    draining: bool,
    plugin: &'a mut PluginStartup,
    /// The process reads the folder's own settings (`--setting-sources` names
    /// `project`). Otherwise "Allow always" rules stay in the session.
    project_settings_trusted: bool,
}
/// Audit B, D1/D4: once per run, the servers the Plugins page passed that
/// Claude Code's init frame reports as failed or wanting a sign-in.
#[derive(Default)]
struct PluginStartup {
    names: Vec<String>,
    reported: bool,
}
fn private_result(
    resources: &ActorResources,
    inbox: &ActorInbox,
    snapshot: &Value,
    stopped: bool,
    secrets: &[String],
) -> Result<(), String> {
    let identity = snapshot["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| NativeIdentity::Claude {
            session_id: s.into(),
        });
    if let Some(identity) = identity.clone() {
        inbox.set_identity(identity);
    }
    let outcome = if let Some(failure) = snapshot["failure"].as_str() {
        ActorOutcome::Failed(failure.into())
    } else if snapshot["success"] == true {
        ActorOutcome::Completed
    } else if stopped {
        ActorOutcome::Stopped
    } else {
        ActorOutcome::Failed("claude_native_result_incomplete".into())
    };
    let mut answer = codevalanche_agent_process::redaction::owner(
        snapshot["answer"].as_str().unwrap_or(""),
        secrets,
    );
    if let Some(NativeIdentity::Claude { session_id }) = &identity {
        answer = answer.replace(session_id, "[codevalanche-control-plane-redacted]");
    }
    resources
        .sink
        .result(ActorResult {
            identity,
            answer,
            outcome,
            usage: snapshot.get("usage").filter(|v| !v.is_null()).cloned(),
            context: snapshot.get("context").filter(|v| !v.is_null()).cloned(),
        })
        .map_err(|e| e.code)
}
fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
/// S4 (RV1 G1): a Stop leaves a tail to skip only when its turn has not
/// delivered its terminal result yet; otherwise the next turn's frames are
/// its own, even if that turn never sends an init.
fn stop_leaves_a_tail(turn_has_result: bool) -> bool {
    !turn_has_result
}
impl FrameIngress<'_> {
    fn line(&mut self, text: &str) -> Result<(), String> {
        if let Ok(frame) = serde_json::from_str::<Value>(text) {
            let active = !self.parked && !self.draining && !*self.interrupted_tail && !self.inbox.stop_requested();
            if active && frame["type"] == "user" && frame["isReplay"] == true
                && frame["parent_tool_use_id"].is_null() && self.collector.owns_session_frame(&frame) {
                if let (Some(expected), Some(session)) = (self.resources.sink.send_message_uuid(), frame["session_id"].as_str()) {
                    if frame["uuid"] == expected {
                        self.resources.sink.turn_input_accepted(&[session, expected]).map_err(|e| e.code)?;
                    }
                }
            }
            if let Some(id) = super::claude_command_output::CommandOutput::reply_id(&frame) {
                if active {
                    if let Some((tool, output)) = self.controls.command_output.accept(id, &frame["response"], Instant::now()) {
                        // A display sample belongs in the journal, never in the CLI's result.
                        let event = self.collector.command_output_evidence(tool, output);
                        let _ = self.resources.sink.commit(event);
                    }
                }
                return Ok(()); // Includes replies that crossed a Stop or a handoff.
            }
            if active && self.collector.owns_session_frame(&frame) {
                self.controls.command_output.observe(&frame, Instant::now());
            }
            // Claude Code reports its limits once per process (and on a status
            // change): file them from the raw frame, parked, pre-init or between
            // turns alike. Owner, 9 Nov 2026: the card stayed empty.
            if let Some(row) = codevalanche_claude_adapter::usage_rows::frame_row(&frame, epoch_ms()) {
                self.resources.model.record_subscription_usage(&row);
            }
            if frame["type"] == "system" && frame["subtype"] == "init" {
                // A new turn's init: whatever the stopped turn still owed (a
                // CLI may end an interrupted turn without a result), nothing
                // from here on is its tail.
                *self.interrupted_tail = false;
                *self.native_init = Some(text.to_owned());
                if !self.plugin.reported && !self.plugin.names.is_empty() {
                    self.plugin.reported = true;
                    let problems = crate::runtime::plugin_launch::claude_startup_problems(&frame["mcp_servers"], &self.plugin.names);
                    for name in &self.plugin.names {
                        let problem = problems.iter().find(|p| &p.name == name).map(|p| p.problem);
                        // An omitted or pending server is not evidence that it connected.
                        if problem.is_some() || frame["mcp_servers"].as_array().is_some_and(|servers| {
                            servers.iter().any(|server| server["name"].as_str() == Some(name.as_str())
                                && server["status"] == "connected")
                        }) {
                            codevalanche_ai_connections::plugin_mcp_health::note_startup("claude-code", name, problem);
                        }
                    }
                    if let Some(sentence) = crate::runtime::plugin_launch::describe_startup_problems(&problems) {
                        self.resources
                            .sink
                            .commit(json!({"kind":"evidence","entry":{"kind":"summary","content":sentence}}))
                            .map_err(|e| e.code)?;
                    }
                }
            }
            // S4: the stopped turn's tail, up to its own `result` (or the next
            // turn's init), stays with it. Claude Code ends the interrupted
            // turn before it reads the next input, and every turn it runs
            // begins with an init, so nothing of a later turn is skipped.
            if *self.interrupted_tail
                && ["assistant", "user", "stream_event", "result"]
                    .contains(&frame["type"].as_str().unwrap_or(""))
            {
                if frame["type"] == "result" {
                    *self.interrupted_tail = false;
                }
                if self.parked {
                    self.resources
                        .sink
                        .commit(json!({"kind":"retained_frame","frame":frame}))
                        .map_err(|e| e.code)?;
                }
                return Ok(());
            }
            if self.parked
                && ["assistant", "user", "stream_event", "result"]
                    .contains(&frame["type"].as_str().unwrap_or(""))
            {
                self.parked_replay.push(text.to_owned());
                self.resources
                    .sink
                    .commit(json!({"kind":"retained_frame","frame":frame}))
                    .map_err(|e| e.code)?;
            }
            if frame["type"] == "system" {
                if frame["subtype"] == "task_started" && frame["is_backgrounded"] == true {
                    if let Some((id, task)) = background_task(&frame) {
                        self.background.insert(id, task);
                    }
                }
                if ["task_notification", "task_updated"]
                    .contains(&frame["subtype"].as_str().unwrap_or(""))
                    && ["completed", "failed", "stopped", "killed"].contains(
                        &frame
                            .get("patch")
                            .filter(|p| p.is_object())
                            .unwrap_or(&frame)["status"]
                            .as_str()
                            .unwrap_or(""),
                    )
                {
                    if let Some(id) = frame["task_id"].as_str() {
                        self.background.remove(id);
                    }
                }
                if frame["subtype"] == "background_tasks_changed" {
                    if let Some(tasks) = frame["tasks"].as_array() {
                        if let Some(tasks) = tasks
                            .iter()
                            .map(background_task)
                            .collect::<Option<Vec<_>>>()
                        {
                            *self.background = tasks.into_iter().collect();
                        }
                    }
                }
                self.inbox.set_background_hold(!self.background.is_empty());
                if self.parked {
                    if let Some(context) = self.parked_context {
                        context.note_tasks(self.parked_session, self.background.keys());
                    }
                }
            }
            // A turn the parked CLI starts by itself is offered to the run owner.
            if let Some(event) = self.inbox.observe_parked_frame(&frame, self.parked) {
                self.resources.sink.commit(event).map_err(|e| e.code)?;
            }
            if self.controls.accept(&frame) {
                return Ok(());
            }
            if frame["type"] == "control_request" {
                if self.draining {
                    return Ok(());
                }
                let id = frame["request_id"]
                    .as_str()
                    .ok_or("claude_request_identity_invalid")?
                    .to_owned();
                if let Some(response) = self.delete_guard.response(&id, &frame["request"]) {
                    return write(self.process.as_deref_mut().ok_or("claude_stdin_closed")?, &response);
                }
                if frame["request"]["subtype"] == "can_use_tool" {
                    if !self.pending.contains_key(&id) {
                        let mut request = frame["request"].clone();
                        if !self.project_settings_trusted && request.get("permission_suggestions").is_some() {
                            request["permission_suggestions"] = crate::runtime::native_controls::claude_project_suggestions(&request["permission_suggestions"], false);
                        }
                        self.resources.sink.commit(json!({"kind":"native_request","id":id,"method":"can_use_tool","params":request})).map_err(|e|e.code)?;
                        self.pending.insert(id, request);
                    }
                } else if frame["request"]["subtype"] == "request_user_dialog" {
                    write(
                        self.process.as_deref_mut().ok_or("claude_stdin_closed")?,
                        &json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":{"behavior":"cancelled"}}}),
                    )?;
                } else if frame["request"]["subtype"] == "hook_callback" {
                    self.resources
                        .sink
                        .commit(json!({"kind":"native_hook","id":id,"params":frame["request"]}))
                        .map_err(|e| e.code)?;
                    self.pending.insert(id, frame["request"].clone());
                } else {
                    write(
                        self.process.as_deref_mut().ok_or("claude_stdin_closed")?,
                        &json!({"type":"control_response","response":{"subtype":"error","request_id":id,"error":"Unsupported control request subtype"}}),
                    )?;
                }
                return Ok(());
            }
            if frame["type"] == "control_cancel_request" {
                if self.draining {
                    return Ok(());
                }
                if let Some(id) = frame["request_id"].as_str() {
                    if self.pending.remove(id).is_some() {
                        self.resources
                            .sink
                            .commit(json!({"kind":"native_request_withdrawn","id":id}))
                            .map_err(|e| e.code)?;
                    }
                }
                return Ok(());
            }
        }
        self.collector.ingest_stdout(text);
        for frame in self.collector.take_transport_frames() {
            self.resources.model.observe_transport_frame(&frame);
        }
        for row in self.collector.take_usage_rows() {
            self.resources.model.record_subscription_usage(&row);
        }
        let snapshot = self.collector.snapshot();
        if snapshot["identityFailure"].is_null() {
            if let Some(session) = snapshot["sessionId"].as_str().filter(|s| !s.is_empty()) {
                self.inbox.set_identity(NativeIdentity::Claude {
                    session_id: session.into(),
                });
            }
        }
        Ok(())
    }
}

/// How long a dropped connection may be retried, with no model output in
/// between, before the turn ends (Claude Code's own ladder runs for minutes).
pub(crate) const CONNECTION_LOST_LIMIT_MS: u64 = 60_000;

/// M0-8: the reason a revoked account binding carries
/// (`native_account_credentials_stale` with `details.reason`), and nothing else.
pub(crate) fn account_revocation(error: &crate::AgentError) -> Option<&'static str> {
    if error.code != "native_account_credentials_stale" {
        return None;
    }
    let reason = error.details.as_ref()?.get("reason")?.as_str()?;
    ["account_changed", "credentials_missing", "account_unreadable"].into_iter().find(|known| *known == reason)
}

pub fn spawn(mut resources: ActorResources, config: ClaudeRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut closure = true;
        // P13: the containment a failed turn keeps after its CLI ended.
        let mut kept: Option<AgentProcess> = None;
        let result = (|| -> Result<(), String> {
            resources.assert_current().map_err(|e| e.code)?;
            resources.model.admit_turn().map_err(|e| e.code)?;
            let args = codevalanche_claude_adapter::build_args(&config.launch_options)?;
            // N1-02: a resumed (or forked) session the CLI may no longer have.
            let config_resumed =
                config.launch_options["resume"] == true || config.launch_options["forkFrom"].is_object();
            let project_settings_trusted = args
                .windows(2)
                .any(|w| w[0] == "--setting-sources" && w[1].split(',').any(|s| s == "project"));
            let launch = resources
                .model
                .launch_material(&args)
                .map_err(|e| e.code)?
                .into_launch(config.helper);
            let starts_full = config.launch_options["permissionMode"] == FULL_MODE;
            let mut delete_guard = DeleteGuard::new(launch.cwd.clone());
            // S4: a retained CLI's Stop is the actor's to carry out (native
            // interrupt, then the turn's processes); only retirement, or a turn
            // whose processes outlive the Stop, closes the whole containment.
            let turn_scoped = resources.sink.retain_idle_process();
            inbox.set_turn_scoped(turn_scoped);
            if turn_scoped {
                inbox.set_ends_cli_alone();
            }
            let runner = if turn_scoped {
                inbox.runner_deferring_stop(resources.runner.clone())
            } else {
                inbox.runner_with_owned_stop(resources.runner.clone(), false)
            };
            // The first prompt is a send: the source's fence is held from the spawn to the write.
            let mut first_prompt = Some(resources.model.hold_prompt().map_err(|e| e.code)?);
            let mut process =
                super::started(&mut closure, resources.spawn_process(launch, runner))
                    .map_err(|e| { super::spawn_failure_diagnostic(resources.sink.as_ref(), "claude", &e); "claude_spawn_failed" })?;
            // #183: the child started; a fork's announcement goes on the run.
            resources.sink.fork_point(None).map_err(|e| e.code)?;
            let mut known_secrets = config.collector_options["knownSecrets"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>();
            let mut collector = Collector::new(config.collector_options);
            let started = Instant::now();
            let mut flow = install_flow(&mut collector, started);
            let mut live_input_open = true;
            let mut native_exit: Option<i32> = None;
            let mut direct_exit_observed: Option<Instant> = None;
            let mut controls = LiveControls::default();
            let mut pending: BTreeMap<String, Value> = BTreeMap::new();
            let mut bytes = ClaudeBytes::default();
            let mut emitted = 0;
            let mut parked = false;
            let mut background: BTreeMap<String, Value> = BTreeMap::new();
            let mut mcp = config.mcp;
            let mut plugin = config.plugin;
            let mut plugin_startup = PluginStartup { names: plugin.as_ref().map(|p| p.server_names.clone()).unwrap_or_default(), reported: false };
            let mut parked_context = config.parked;
            let mut parked_session = String::new();
            // M0-8: why a parked child's binding was revoked, so its stopped
            // background work is recorded with the reason instead of vanishing.
            let mut revoked: Option<&'static str> = None;
            let mut accepts_effort = config.accepts_effort;
            let mut retained_resources: Vec<ActorResources> = Vec::new();
            let mut retained_mcp = Vec::new();
            let mut native_init: Option<String> = None;
            let mut parked_replay: Vec<String> = Vec::new();
            let mut interrupted_tail = false;
            // S4: when the current turn began, on the clock of process creation
            // times. The first turn begins at the CLI's first init (its startup
            // servers come before it); an adopted turn when its input is written.
            let mut turn_began: Option<codevalanche_agent_process::turn_processes::TurnBegan> = None;
            // Sol #24 (S24-S4-01): the first turn's start is the CLI's init,
            // which this loop may read late; until then, the last moment
            // its queue was surely empty (before the input, at first).
            let mut late_start = codevalanche_agent_process::turn_processes::LateStart::new(codevalanche_agent_process::turn_processes::clock());
            // S37-03: when the CLI parked (its last empty queue before the
            // result, S37-05), and when it began a turn of its own
            // while parked (read as the first turn's start is), for the run
            // that adopts that turn later.
            let mut parked_at = 0u64;
            let mut parked_turn_read: Option<codevalanche_agent_process::turn_processes::TurnBegan> = None;
            let mut turn_stopped = false;
            let run_result = (|| -> Result<(), String> {
                if starts_full {
                    let cancelled = || inbox.retire_requested() || inbox.stop_requested();
                    if cancelled() {
                        return Ok(());
                    }
                    let initialized = delete_guard.initialize(&mut controls, &mut process, None);
                    if cancelled() {
                        return Ok(());
                    }
                    initialized?;
                    loop {
                        if cancelled() {
                            return Ok(());
                        }
                        controls.expire(Instant::now());
                        delete_guard.advance(&mut controls, &mut process)?;
                        if delete_guard.ready() {
                            break;
                        }
                        let event = DeleteGuard::next_initialization_event(&mut process);
                        if cancelled() {
                            return Ok(());
                        }
                        if let Some(event) = event? {
                            bytes.event(event, &mut FrameIngress {
                                collector: &mut collector,
                                controls: &mut controls,
                                delete_guard: &delete_guard,
                                resources: &resources,
                                inbox: &inbox,
                                pending: &mut pending,
                                background: &mut background,
                                native_init: &mut native_init,
                                parked_replay: &mut parked_replay,
                                interrupted_tail: &mut interrupted_tail,
                                process: Some(&mut process),
                                parked,
                                parked_context: parked_context.as_ref(),
                                parked_session: &parked_session,
                                draining: false,
                                plugin: &mut plugin_startup,
                                project_settings_trusted,
                            })?;
                        }
                    }
                    late_start = codevalanche_agent_process::turn_processes::LateStart::new(codevalanche_agent_process::turn_processes::clock());
                    if cancelled() {
                        return Ok(());
                    }
                }
                write(&mut process, &config.initial_input)?;
                resources.sink.turn_input_written();
                if let Some(material)=&resources.accepted_material {material.claude_input_written(&config.initial_input,resources.sink.as_ref()).map_err(|e|e.code)?;}
                drop(first_prompt.take());
                let mut idle = super::idle_check::IdleCheck::default();
                loop {
                    if inbox.retire_requested() {
                        break;
                    }
                    if parked || inbox.stop_requested() {
                        delete_guard.cancel_live();
                    }
                    if inbox.stop_requested() && turn_scoped && !turn_stopped {
                        // n10 NATIV: Stop is the CLI's own interrupt, nothing
                        // more; the CLI and what the agent started stay.
                        turn_stopped = true;
                        if !parked {
                            controls.interrupt(&inbox, |frame| write(&mut process, frame))?;
                        }
                    }
                    if inbox.stop_requested() && !parked {
                        controls.command_output.clear();
                        if background.is_empty() && !turn_scoped {
                            break;
                        }
                        if !turn_scoped {
                            controls.interrupt(&inbox, |frame| write(&mut process, frame))?;
                        }
                        for (id, _) in std::mem::take(&mut pending) {
                            resources
                                .sink
                                .commit(json!({"kind":"native_request_withdrawn","id":id}))
                                .map_err(|e| e.code)?;
                            write(
                                &mut process,
                                &json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":{"behavior":"deny","message":"Tool permission request aborted","interrupt":true}}}),
                            )?;
                        }
                        parked_session = collector.snapshot()["sessionId"]
                            .as_str()
                            .unwrap_or("")
                            .to_owned();
                        if let Some(context) = &parked_context {
                            context.note_tasks(&parked_session, background.keys());
                        }
                        route_mcp(mcp.as_ref(), &retained_mcp, None);
                        parked = true;
                        // RV1 P1: before the CLI wrote the result just read, not the read.
                        parked_at = late_start.last_empty();
                        parked_turn_read = None;
                        // The interrupt was written to an open turn: its tail
                        // (ending in its `result`) is still to come. A turn
                        // whose result is already in owes nothing (RV1 G1).
                        interrupted_tail = stop_leaves_a_tail(collector.has_terminal_outcome());
                        inbox.set_retained(true);
                        let result = collector.snapshot();
                        private_result(&resources, &inbox, &result, true, &known_secrets)?;
                        // The run ended: its plugin files go, as the incumbent's cleanup.
                        drop(plugin.take());
                        resources.sink.commit(json!({"kind":"actor_parked","sessionId":parked_session,"taskCount":background.len(),"reason":"foreground_stopped","answer":result["answer"],"answerComplete":result["success"]==true,"result":result})).map_err(|e|e.code)?;
                    }
                    let quiet = parked && !interrupted_tail && background.is_empty() && pending.is_empty()
                        && controls.idle() && delete_guard.idle() && !inbox.harness_turn_holds()
                        && !inbox.parked_turn_started() && !inbox.stop_requested()
                        && flow.borrow().pending_follow_ups() == 0 && !flow.borrow().ack_pending();
                    let checked = super::claude_held::checks(&inbox, &resources, &retained_resources, &mut revoked, &mut idle, quiet);
                    if let Err(code) = checked {
                        // P13 (execuție 36): a failed check while parked ends the CLI
                        // only; what the agent left running lives until it is closed.
                        if parked {
                            owned_idle::hold_background_after_failed_check(&inbox, &mut process);
                        }
                        return Err(code);
                    }
                    // Sabotage probe 2 (27 Nov 2026): with the network cut the
                    // CLI retried for minutes while the row said "retrying:
                    // unknown". Past the limit the turn ends with its reason
                    // (`claude_cli_connection_lost`, a plain sentence in 17
                    // languages); what it wrote stays where it was.
                    if !parked && collector.connection_lost_for_ms().is_some_and(|ms| ms >= CONNECTION_LOST_LIMIT_MS) {
                        return Err("claude_cli_connection_lost".into());
                    }
                    controls.expire(Instant::now());
                    delete_guard.advance(&mut controls, &mut process)?;
                    let mut handled_command = false;
                    while let Ok(message) = inbox.commands.try_recv() {
                        handled_command = true;
                        if parked {
                            if let Err(reason) = super::claude_held::checks(&inbox, &resources, &retained_resources, &mut revoked, &mut idle, false) {
                                let _ = message.reply.try_send(ControlReply::Refused("retained_cli_check_failed".into()));
                                owned_idle::hold_background_after_failed_check(&inbox, &mut process);
                                return Err(reason);
                            }
                        }
                        match message.command {
                            ControlCommand::CodexHandoff(_) | ControlCommand::TurnHandoff(_) => {
                                let _ = message.reply.try_send(ControlReply::Refused("provider_handoff_unsupported".into()));
                            }
                            ControlCommand::ClaudeHandoff(handoff) => {
                                // A turn the CLI started by itself may already wait on a
                                // request; its adopting run receives it (Node replays it).
                                if !parked
                                    || (!pending.is_empty() && !handoff.initial_input.is_null())
                                    || handoff.resources.model.facts().choice
                                        != resources.model.facts().choice
                                    || handoff.resources.model.facts().credential_generation
                                        != resources.model.facts().credential_generation
                                {
                                    let _ = message.reply.try_send(ControlReply::Refused(
                                        "retained_child_binding_mismatch".into(),
                                    ));
                                    continue;
                                }
                                // `managedGuard.adopt`: a new prompt is a send under the adopting
                                // run's source; a turn the CLI began by itself is not.
                                let already_started = handoff.initial_input.is_null();
                                let adopting = if already_started {
                                    crate::ports::PromptHold::none()
                                } else {
                                    match handoff.resources.model.hold_prompt() {
                                        Ok(hold) => hold,
                                        Err(error) => {
                                            let _ = message.reply.try_send(ControlReply::Refused(error.code));
                                            continue;
                                        }
                                    }
                                };
                                hold_mcp(mcp.as_ref(), &retained_mcp, handoff.mcp.as_ref());
                                handoff.resources.assert_current().map_err(|e| e.code)?;
                                // Transfer returns the next authority's owned setup
                                // reservation. Keep that one transaction through the
                                // model recheck and input write; acquiring it again
                                // would deadlock the same native revocation mutex.
                                let _guard = if already_started {
                                    handoff.authority.transfer_started_turn()
                                } else {
                                    handoff.authority.transfer()
                                }
                                .map_err(|e| e.code)?;
                                handoff
                                    .resources
                                    .model
                                    .assert_current()
                                    .map_err(|e| e.code)?;
                                // S4: the adopted turn's Stop is its own. A turn the CLI
                                // already began keeps the start read while parked, never
                                // "now"; with the run's own input, only while that turn
                                // still runs (S37-03, S37-05, F3-V2 RV2 N-a); otherwise a
                                // turn the app writes begins here.
                                turn_began = Some(codevalanche_agent_process::turn_processes::adopted_start(
                                    parked_turn_read.take(),
                                    inbox.parked_turn_running(),
                                    parked_at,
                                    codevalanche_agent_process::turn_processes::clock(),
                                    !already_started,
                                ));
                                turn_stopped = false;
                                inbox.set_turn_processes_left(None);
                                // Null input adopts a turn the same CLI already began.
                                if !already_started {
                                    write(&mut process, &handoff.initial_input)?;
                                    handoff.resources.sink.turn_input_written();
                                    if let Some(material)=&handoff.resources.accepted_material {material.claude_input_written(&handoff.initial_input,handoff.resources.sink.as_ref()).map_err(|e|e.code)?;}
                                }
                                drop(adopting);
                                if let Some(context) = &parked_context {
                                    context.forget(&parked_session);
                                }
                                let old_resources = std::mem::replace(&mut resources, handoff.resources);
                                old_resources.model.release_local_engine();
                                retained_resources.push(old_resources);
                                if let Some(old) = std::mem::replace(&mut mcp, handoff.mcp) {
                                    retained_mcp.push(old);
                                }
                                route_mcp(mcp.as_ref(), &retained_mcp, mcp.as_ref());
                                parked_context = handoff.parked;
                                accepts_effort = handoff.accepts_effort;
                                known_secrets = handoff.collector_options["knownSecrets"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect();
                                collector = Collector::new(handoff.collector_options);
                                controls.command_output.clear();
                                // Replay the actual captured init, never a synthesized
                                // identity frame, before an adopted process's later output.
                                if let Some(init) = &native_init {
                                    collector.ingest_stdout(init);
                                }
                                for line in parked_replay.drain(..) {
                                    collector.ingest_stdout(&line);
                                }
                                // A replayed limit is an earlier reading, already filed when it arrived.
                                let _ = collector.take_usage_rows();
                                collector.inherit_background_tasks(
                                    &background.values().cloned().collect::<Vec<_>>(),
                                );
                                flow = install_flow(&mut collector, started);
                                live_input_open = true;
                                if handoff.initial_input.is_null() {
                                    // The run takes a turn the CLI started by itself.
                                    flow.borrow_mut().note_harness_turn();
                                    collector.note_harness_turn();
                                }
                                emitted = 0;
                                parked = false;
                                inbox.adopted();
                                inbox.set_retained(false);
                                let _ = message.reply.try_send(ControlReply::Accepted);
                                for (id, request) in &pending {
                                    let event = if request["subtype"] == "hook_callback" {
                                        json!({"kind":"native_hook","id":id,"params":request})
                                    } else {
                                        json!({"kind":"native_request","id":id,"method":"can_use_tool","params":request})
                                    };
                                    resources.sink.commit(event).map_err(|e| e.code)?;
                                }
                            }
                            ControlCommand::Respond { id, result, error } => {
                                let key = id.as_str().unwrap_or("");
                                if !pending.contains_key(key) {
                                    let _ = message.reply.try_send(ControlReply::Refused(
                                        "native_request_not_pending".into(),
                                    ));
                                    continue;
                                }
                                // The decision must commit before native delivery; questions use the same journal hook.
                                resources.sink.commit(json!({"kind":"decision","id":id,"result":result,"error":error})).map_err(|e|e.code)?;
                                write(
                                    &mut process,
                                    &json!({"type":"control_response","response":{"subtype":if error.is_some(){"error"}else{"success"},"request_id":id,"response":result,"error":error}}),
                                )?;
                                pending.remove(key);
                                let _ = message.reply.try_send(ControlReply::Accepted);
                            }
                            ControlCommand::Effort {
                                picked_choice,
                                effort,
                            } => {
                                if picked_choice != resources.model.facts().choice
                                    || !accepts_effort
                                {
                                    let _ = message.reply.try_send(ControlReply::NextTurn);
                                    continue;
                                }
                                let frame = controls.begin(
                                    "apply_flag_settings",
                                    json!({"settings":{"effortLevel":effort}}),
                                    message.reply,
                                );
                                write(&mut process, &frame)?;
                            }
                            ControlCommand::Permission {
                                picked_choice,
                                mode,
                            } => {
                                if picked_choice != resources.model.facts().choice {
                                    let _ = message.reply.try_send(ControlReply::NextTurn);
                                    continue;
                                }
                                delete_guard.permission(&mut controls, &mut process, &mode, message.reply)?;
                            }
                            // Subagent control belongs to a Codex connection.
                            ControlCommand::Subagent { .. } => {
                                let _ = message.reply.try_send(ControlReply::NextTurn);
                            }
                            ControlCommand::Steer {
                                text,
                                client_message_id,
                                ..
                            } => {
                                let Some(message_id) =
                                    client_message_id.filter(|id| !id.trim().is_empty())
                                else {
                                    let _ = message.reply.try_send(ControlReply::Refused(
                                        "run_not_live_or_identity_missing".into(),
                                    ));
                                    continue;
                                };
                                // The incumbent live-input registry refuses once
                                // stdin is closed, the turn retired its input or
                                // the run is stopping: the message waits for a
                                // next turn and nothing is written.
                                if parked
                                    || !live_input_open
                                    || inbox.stop_requested()
                                    || inbox.retire_requested()
                                {
                                    let _ = message.reply.try_send(ControlReply::NextTurn);
                                    continue;
                                }
                                // `managedGuard.send`: a source that no longer takes new prompts
                                // leaves the message for a next turn, and nothing is written.
                                let Ok(sending) = resources.model.hold_prompt() else {
                                    let _ = message.reply.try_send(ControlReply::NextTurn);
                                    continue;
                                };
                                flow.borrow_mut().note_follow_up_delivered();
                                let line = codevalanche_claude_adapter::user_message_line(&text);
                                let written = process.write(line.as_bytes());
                                drop(sending);
                                if written.is_err() {
                                    flow.borrow_mut().rollback_follow_up_delivery();
                                    let _ = message.reply.try_send(ControlReply::NextTurn);
                                    continue;
                                }
                                // The bytes landed: from here a failure is
                                // indeterminate, never "not delivered". Delivery
                                // is not pickup; the collector now owes this
                                // message a picked-up record from later frames.
                                let turn = collector.active_turn_id();
                                collector.flush_held();
                                let delivered = commit_events(&collector.snapshot(), &mut emitted, resources.sink.as_ref())
                                    .and_then(|()| {
                                        resources.sink.commit(json!({"kind":"steer_ack","source":"claude_cli","clientMessageId":message_id,"status":"accepted","accepted":true,"turnId":turn})).map_err(|e|e.code)
                                    });
                                if let Err(error) = delivered {
                                    let _ = message.reply.try_send(ControlReply::Indeterminate);
                                    return Err(error);
                                }
                                collector.note_steer_delivered(&message_id, Some(&text));
                                let _ = message.reply.try_send(ControlReply::Accepted);
                            }
                        }
                    }
                    let asked = codevalanche_agent_process::turn_processes::clock();
                    if !parked && !inbox.stop_requested() {
                        if let Some(read) = controls.command_output.next_read(Instant::now()) {
                            let _ = write(&mut process, &read);
                        }
                    }
                    match process.recv_timeout(Duration::from_millis(10)) {
                        Ok(ProcessEvent::Exit(code)) => {
                            native_exit = Some(code);
                            break;
                        }
                        Ok(event) => {
                            let mut denied = false;
                            let result = bytes.receive(
                                event,
                                &mut FrameIngress {
                                    collector: &mut collector,
                                    controls: &mut controls,
                                    delete_guard: &delete_guard,
                                    resources: &resources,
                                    inbox: &inbox,
                                    pending: &mut pending,
                                    background: &mut background,
                                    native_init: &mut native_init,
                                    parked_replay: &mut parked_replay,
                                    interrupted_tail: &mut interrupted_tail,
                                    process: Some(&mut process),
                                    parked,
                                    parked_context: parked_context.as_ref(),
                                    parked_session: &parked_session,
                                    draining: false,
                                    plugin: &mut plugin_startup,
                                    project_settings_trusted,
                                },
                                || {
                                    if !parked { return Ok(true); }
                                    let result = super::claude_held::checks(
                                        &inbox, &resources, &retained_resources, &mut revoked, &mut idle, false,
                                    );
                                    denied = result.is_err();
                                    result.map(|_| true)
                                },
                            );
                            if denied {
                                owned_idle::hold_background_after_failed_check(&inbox, &mut process);
                            }
                            result?;
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
                            idle.timeout();
                            late_start.queue_was_empty_at(asked);
                            if quiet && !handled_command && !collector.poll_delta_window() {
                                parked_turn_read = None;
                                continue;
                            }
                            if !parked {
                                if let Some(code) = process.child_exit_code() {
                                    let observed = direct_exit_observed.get_or_insert_with(Instant::now);
                                    if observed.elapsed() >= Duration::from_secs(2) { native_exit = Some(code); break; }
                                }
                            }
                        }
                        Err(_) => break,
                    }
                    collector.poll_delta_window();
                    flow.borrow_mut().poll(started.elapsed().as_millis() as u64);
                    apply_flow_actions(
                        &flow,
                        &mut collector,
                        &mut emitted,
                        &resources,
                        Some(&mut process),
                        &mut live_input_open,
                    )?;
                    if collector.snapshot()["backgroundHoldPending"] == true {
                        collector.release_background_hold();
                    }
                    if parked {
                        if !inbox.parked_turn_started() {
                            parked_turn_read = None;
                        } else if parked_turn_read.is_none() {
                            // Read as the first turn's init is: what was created
                            // before the last empty queue is older; from now on, the
                            // turn's; in between, unplaced (S37-03, S24-S4-01).
                            parked_turn_read = Some(late_start.read_at(codevalanche_agent_process::turn_processes::clock()));
                        }
                    }
                    let snapshot = collector.snapshot();
                    if turn_began.is_none() && snapshot["sessionId"].as_str().is_some_and(|s| !s.is_empty()) {
                        // The turn's processes start only after the model asks
                        // for a tool, far after init; the CLI's startup servers
                        // come just before init. Read on time, the init is
                        // the exact start (the servers stay older). Read late,
                        // a process created between the last empty queue and
                        // this read cannot be placed: the sweep says so and
                        // the Stop closes the containment (S24-S4-01).
                        turn_began = Some(late_start.read_at(codevalanche_agent_process::turn_processes::clock()));
                    }
                    inbox
                        .completed_answer
                        .store(snapshot["success"] == true, Ordering::Release);
                    commit_events(&snapshot, &mut emitted, resources.sink.as_ref())?;
                    if collector.has_fatal_projection() {
                        return Err("claude_projection_refused".into());
                    }
                    if collector.has_terminal_outcome() && !parked {
                        let tasks = collector.live_background_tasks();
                        // 1.1.69.4 P0b: a turn that ended in an error (an API
                        // refusal, run_892) is over; parked, its run would
                        // never settle and the Studio would say "Working".
                        if tasks.is_empty() && (!resources.sink.retain_idle_process() || snapshot["success"] != true) {
                            break;
                        }
                        background = tasks.iter().filter_map(background_task).collect();
                        route_mcp(mcp.as_ref(), &retained_mcp, None);
                        private_result(&resources, &inbox, &snapshot, false, &known_secrets)?;
                        drop(plugin.take());
                        parked_session = snapshot["sessionId"].as_str().unwrap_or("").to_owned();
                        if let Some(context) = &parked_context {
                            context.note_tasks(&parked_session, background.keys());
                        }
                        parked = true;
                        // RV1 P1: before the CLI wrote the result just read, not the read.
                        parked_at = late_start.last_empty();
                        parked_turn_read = None;
                        inbox.set_retained(true);
                        // S4.4: a normal end stops nothing; what the turn left
                        // running is counted, for the task's facts.
                        if let (true, Some(since)) = (turn_scoped, turn_began) {
                            let left = process
                                .turn_processes(since, Duration::from_millis(500))
                                .ok()
                                .flatten()
                                .map(|(_, left)| left);
                            inbox.set_turn_processes_left(left);
                        }
                        resources.sink.commit(json!({"kind":"actor_parked","sessionId":snapshot["sessionId"],"taskCount":background.len(),"answer":snapshot["answer"],"answerComplete":snapshot["success"]==true,"result":snapshot})).map_err(|e|e.code)?;
                    }
                    if parked && background.is_empty() && !inbox.harness_turn_holds() && !resources.sink.retain_idle_process() {
                        break;
                    }
                }
                Ok(())
            })();
            drop(first_prompt.take());
            // RV1 F3: every exit after this point still settles the parked record.
            // P13 (execuție 36): a turn that ended badly (a failed check, the connection
            // lost, a CLI that exited, a failed run) ends its CLI only; the Job is held below.
            let mut holding = turn_scoped && !inbox.retire_requested() && !inbox.stop_requested();
            let drained = (|| -> Result<(), String> {
                for (id, _) in std::mem::take(&mut pending) {
                    let _ = write(
                        &mut process,
                        &json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":{"behavior":"deny","message":"Tool permission request aborted","interrupt":true}}}),
                    );
                }
                controls.close();
                route_mcp(mcp.as_ref(), &retained_mcp, None);
                let tail = super::claude_held::end(&mut process, &mut holding, &mut closure)?;
                inbox.set_retained(false);
                inbox.set_background_hold(false);
                // A failed callback can leave more frames in the same pipe read.
                // Discard untrusted output while still completing process cleanup.
                let mut ingress = FrameIngress {
                    collector: &mut collector,
                    controls: &mut controls,
                    delete_guard: &delete_guard,
                    resources: &resources,
                    inbox: &inbox,
                    pending: &mut pending,
                    background: &mut background,
                    native_init: &mut native_init,
                    parked_replay: &mut parked_replay,
                    interrupted_tail: &mut interrupted_tail,
                    process: None,
                    parked,
                    parked_context: parked_context.as_ref(),
                    parked_session: &parked_session,
                    draining: true,
                    plugin: &mut plugin_startup,
                    project_settings_trusted,
                };
                let mut check_tail = || {
                    if !parked { return Ok(true); }
                    Ok(revoked.is_none() && super::claude_held::checks(
                        &inbox, &resources, &retained_resources, &mut revoked,
                        &mut super::idle_check::IdleCheck::default(), false,
                    ).is_ok())
                };
                for event in tail {
                    if let ProcessEvent::Exit(code) = &event {
                        native_exit = Some(*code);
                    }
                    bytes.receive(event, &mut ingress, &mut check_tail)?;
                }
                bytes.finish(&mut ingress, check_tail)?;
                collector.finalize_with_native_exit(native_exit);
                flow.borrow_mut().dispose();
                // Pickups proven by the drained tail are still records of this run.
                let mut closed_input = false;
                apply_flow_actions(
                    &flow,
                    &mut collector,
                    &mut emitted,
                    &resources,
                    None,
                    &mut closed_input,
                )?;
                let snapshot = collector.snapshot();
                resources
                    .sink
                    .claude_child_report(crate::runtime::claude_failure::ChildReport {
                        identity_failure: snapshot["identityFailure"]["code"].as_str().map(|code| {
                            (code.to_owned(), snapshot["identityFailure"]["message"].as_str().unwrap_or("").to_owned())
                        }),
                        resumed: config_resumed,
                        exit_code: native_exit.unwrap_or(1),
                        stream_bound: !snapshot["sessionId"].is_null() || !snapshot["modelId"].is_null(),
                        stderr_tail: collector.stderr_tail(),
                        collector_failure: snapshot["failure"].as_str().map(str::to_owned),
                        failure_in_cli_words: collector.is_failure_in_cli_words(),
                        has_terminal_result: snapshot["success"] == true,
                        pending_background_tasks: collector.pending_background_tasks().len(),
                    })
                    .map_err(|e| e.code)?;
                if snapshot["success"] != true {
                    resources.sink.quota_observation(
                        crate::runtime::quota_cli::ClaudeQuotaObservation {
                            rate_limit: snapshot["rateLimit"].clone(),
                            assistant_message: snapshot["answer"].as_str().unwrap_or("").into(),
                            has_terminal_result: snapshot["success"] == true,
                            has_terminal_outcome: snapshot["terminal"] == true,
                            session_id: snapshot["sessionId"].as_str().map(str::to_owned),
                            collector_failure: !snapshot["failure"].is_null()
                                || !snapshot["identityFailure"].is_null()
                                || collector.has_fatal_projection(),
                            pending_background_tasks: collector.pending_background_tasks().len(),
                            native_exit,
                        },
                    ).map_err(|e| e.code)?;
                }
                private_result(
                    &resources,
                    &inbox,
                    &snapshot,
                    inbox.stop_requested() || inbox.retire_requested(),
                    &known_secrets,
                )?;
                commit_events(&snapshot, &mut emitted, resources.sink.as_ref())
            })();
            // M0-8: a parked child that this app stopped (its account or access
            // went, its setup changed, or its loop or its close failed) keeps
            // its work as dropped, with the reason and whether its close was
            // confirmed, on every exit (RV1 F3). A Stop or retirement ends cleanly.
            let failed = run_result.is_err() || drained.is_err();
            let stopped = revoked.or_else(|| failed.then_some("stopped_on_error"));
            match (&parked_context, stopped) {
                (Some(context), Some(reason)) if parked => context.drop_work(&parked_session, reason, closure),
                (Some(context), _) if closure => context.forget(&parked_session),
                _ => {}
            }
            drop(mcp);
            drop(retained_mcp);
            drop(retained_resources);
            if holding && drained.is_ok() {
                kept = super::claude_held::keep(&inbox, process);
            }
            drained?;
            run_result
        })();
        inbox.closed();
        inbox.refuse_pending();
        let _ = done.send(ActorCompletion {
            closure_confirmed: closure,
            answered_at_stop: inbox.answered_at_stop(),
            failure: result.err(),
        });
        super::claude_held::hold(&inbox, kept);
    });
    RunningActor { handle, completion }
}

#[cfg(test)]
mod result_commit_tests {
    use super::*;
    use std::sync::Mutex;

    struct Writer {
        records: Mutex<Vec<Value>>,
        prefix: usize,
        fail: bool,
    }

    impl ActorEventSink for Writer {
        fn commit(&self, event: Value) -> crate::AgentResult<()> {
            self.records.lock().unwrap().push(event);
            Ok(())
        }
        fn commit_batch(&self, events: Vec<Value>, durable: &mut dyn FnMut(usize)) -> crate::AgentResult<()> {
            assert_eq!(events.len(), 2);
            self.records.lock().unwrap().extend(events.into_iter().take(self.prefix));
            durable(self.prefix);
            if self.fail {
                return Err("writer_failed".to_owned().into());
            }
            Ok(())
        }
        fn result(&self, _: ActorResult) -> crate::AgentResult<()> {
            unreachable!()
        }
    }

    fn pair() -> Value {
        json!({"events":[
            {"type":"evidence","kind":"stream_json","content":{"type":"result"}},
            {"type":"evidence","kind":"artifact","content":{"format":"codevalanche.claude_cli.run_telemetry.v1"}}
        ]})
    }

    #[test]
    fn final_drain_skips_every_confirmed_record_even_on_a_failed_batch() {
        let snapshot = pair();
        for (prefix, fail) in [(0, true), (1, true), (2, true), (1, false)] {
            let mut writer = Writer { records: Mutex::default(), prefix, fail };
            let mut emitted = 0;
            assert!(commit_events(&snapshot, &mut emitted, &writer).is_err());
            assert_eq!(emitted, prefix);
            writer.fail = false;
            writer.prefix = 2;
            commit_events(&snapshot, &mut emitted, &writer).unwrap();
            assert_eq!(emitted, 2);
            assert_eq!(*writer.records.lock().unwrap(), *snapshot["events"].as_array().unwrap());
        }
    }

    #[test]
    fn result_never_waits_for_missing_telemetry_or_groups_across_a_control() {
        let snapshot = pair();
        let result = &snapshot["events"][0];
        let telemetry = &snapshot["events"][1];
        let writer = Writer { records: Mutex::default(), prefix: 0, fail: true };
        let mut emitted = 0;
        commit_events(&json!({"events":[result]}), &mut emitted, &writer).unwrap();
        assert_eq!(emitted, 1);
        commit_events(&snapshot, &mut emitted, &writer).unwrap();
        assert_eq!(emitted, 2);
        let control = json!({"kind":"native_request"});
        let split = json!({"events":[result, control, telemetry]});
        commit_events(&split, &mut 0, &writer).unwrap();
        assert_eq!(
            json!(*writer.records.lock().unwrap()),
            json!([result, telemetry, result, control, telemetry])
        );
    }
}

#[cfg(test)]
mod n10_m0_8_revocation_tests {
    use super::account_revocation;
    use crate::AgentError;
    #[test]
    fn only_a_revoked_account_binding_carries_a_reason_and_only_a_known_one() {
        let stale = |reason: serde_json::Value| {
            let mut error = AgentError::new(409, "native_account_credentials_stale", "native_account_credentials_stale");
            error.details = Some(serde_json::json!({ "reason": reason }));
            error
        };
        for reason in ["account_changed", "credentials_missing", "account_unreadable"] {
            assert_eq!(account_revocation(&stale(reason.into())), Some(reason));
        }
        assert_eq!(account_revocation(&stale("someone@example.com".into())), None);
        assert_eq!(account_revocation(&AgentError::new(409, "native_account_credentials_stale", "x")), None);
        assert_eq!(account_revocation(&AgentError::new(403, "revoked", "revoked")), None);
    }
}

#[cfg(test)]
mod n10_s4_g1_tests {
    /// RV1 G1: Stop after the turn's result skips nothing of the next turn;
    /// Stop before it skips the stopped turn's tail, as before.
    #[test]
    fn n10_s4_g1_a_stop_after_the_result_leaves_no_tail_to_skip() {
        assert!(!super::stop_leaves_a_tail(true), "the result is in: the next frames are the next turn's");
        assert!(super::stop_leaves_a_tail(false), "an open turn's tail is still to come");
    }
}

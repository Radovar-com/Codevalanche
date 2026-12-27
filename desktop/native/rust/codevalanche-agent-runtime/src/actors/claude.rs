//! Claude's own stdio control loop stays pollable while human decisions wait.
#[path = "claude_delete_guard.rs"]
mod delete_guard;
#[path = "claude_records.rs"]
mod records;
#[path = "claude_default_model.rs"]
mod default_model;
#[path = "claude_result.rs"]
mod result;
#[path = "claude_revocation.rs"]
mod revocation;
pub use super::claude_live_controls::LiveControls;
pub(crate) use records::is_result_pair;
pub(crate) use revocation::account_revocation;
use super::{claude_held::FrameChecks, controls::*, *};
use codevalanche_agent_process::{delete_scope::ProjectFolders, AgentProcess, ProcessEvent};
use codevalanche_claude_adapter::{Collector, StreamAction, StreamFlow, TurnVerdict};
use default_model::DefaultModel;
use delete_guard::{DeleteGuard, FULL_MODE};
use records::commit_events;
use result::{names_another_message, opens_this_turn, private_result, stop_leaves_a_tail};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    path::PathBuf,
    rc::Rc,
    sync::{atomic::Ordering, mpsc},
    time::{Duration, Instant},
};
mod flow;
use flow::{apply_flow_actions, install_flow, take_back, TurnOpening};
mod withdraw;
pub(super) use withdraw::Withdrawal;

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
mod launch_reuse;
pub use launch_reuse::ClaudeReuseKey;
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
    /// cancelled tool result, "[Request interrupted…]" and its `result`).
    /// It ends at that `result` or at the next init, whichever comes first.
    interrupted_tail: &'a mut bool,
    /// No turn is open: the last one ended, or was stopped, and Claude Code opens
    /// each turn with an init (measured, 1.0.128 to 2.1.357, slash commands and
    /// blocked prompts included). A model frame read here is left over from that
    /// turn, its tail after a Stop too: never replayed into the next one, nor read
    /// as its answer. Without an init, `opens_this_turn` ends it.
    between_turns: &'a mut bool,
    opening: &'a mut TurnOpening,
    process: Option<&'a mut AgentProcess>,
    parked: bool,
    parked_context: Option<&'a super::parked::ParkedContext>,
    parked_session: &'a str,
    draining: bool,
    plugin: &'a mut PluginStartup,
    /// The process reads the folder's own settings (`--setting-sources` names
    /// `project`). Otherwise "Allow always" rules stay in the session.
    project_settings_trusted: bool,
    checks: FrameChecks<'a>,
}
/// Audit B, D1/D4: once per run, the servers the Plugins page passed that
/// Claude Code's init frame reports as failed or wanting a sign-in.
#[derive(Default)]
struct PluginStartup {
    names: Vec<String>,
    reported: bool,
    /// `PluginRun::notice`, said once at the first init: Claude Code started
    /// without what the launch could not prepare.
    notice: Option<&'static str>,
}
impl FrameIngress<'_> {
    fn check_now(&mut self) -> Result<(), String> {
        self.checks.now(self.inbox, self.resources)
    }
    fn line(&mut self, text: &str) -> Result<(), String> {
        if self.collector.observing_refusal() {
            // No controls, permissions or tool callbacks from a refused stream.
            self.collector.ingest_stdout(text);
            return Ok(());
        }
        if self.collector.refused_stream_closed() {
            return Ok(());
        }
        if let Ok(frame) = serde_json::from_str::<Value>(text) {
            if self.controls.is_naming_notice(&frame) {
                return Ok(());
            }
            // A follow-up can have its own native turn. Its result may name
            // only the follow-up, even after the replay confirmed pickup.
            let sent = self.resources.sink.send_message_uuid();
            let answers_steer = !self.parked && frame["type"] == "result"
                && self.controls.withdrawal.sent().any(|uuid| {
                    opens_this_turn(&frame, Some(uuid), *self.interrupted_tail)
                });
            let foreign_result = !answers_steer && names_another_message(&frame, sent);
            if !self.parked && *self.between_turns
                && (answers_steer || opens_this_turn(&frame, sent, *self.interrupted_tail)) {
                *self.interrupted_tail = false;
                *self.between_turns = false;
            }
            let active = !self.parked && !self.draining && !*self.between_turns && !self.inbox.stop_requested();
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
            if let Some(row) = codevalanche_claude_adapter::usage_rows::frame_row(&frame, records::epoch_ms()) {
                self.resources.model.record_subscription_usage(&row);
            }
            let late_init = frame["type"] == "system" && frame["subtype"] == "init" && std::mem::take(&mut self.opening.stopped_init);
            if late_init {
                *self.native_init = Some(text.to_owned());
            } else if frame["type"] == "system" && frame["subtype"] == "init" {
                // A new turn's init: whatever the stopped turn still owed (a
                // CLI may end an interrupted turn without a result), nothing
                // from here on is its tail.
                *self.interrupted_tail = false;
                *self.between_turns = false;
                *self.native_init = Some(text.to_owned());
                if let Some(code) = self.plugin.notice.take() {
                    // A code, never words: the conversation says it in the person's language.
                    self.resources
                        .sink
                        .commit(json!({"kind":"evidence","entry":{"kind":"summary","content":code,"notice":code}}))
                        .map_err(|e| e.code)?;
                }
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
            // S4: what the last turn still sends stays with it, up to the next
            // turn's init, so nothing of a later turn is skipped.
            if *self.between_turns
                && ["assistant", "user", "stream_event", "result"]
                    .contains(&frame["type"].as_str().unwrap_or(""))
            {
                if frame["type"] == "result" {
                    let mine = !self.parked && !*self.interrupted_tail && !foreign_result;
                    self.opening.result(mine && frame["is_error"] == true, text);
                    *self.interrupted_tail = false;
                    if self.parked {
                        records::late_usage(self.resources, self.collector, &frame);
                    }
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
                *self.between_turns = frame["type"] == "result";
                self.resources
                    .sink
                    .commit(json!({"kind":"retained_frame","frame":frame}))
                    .map_err(|e| e.code)?;
            }
            if !self.parked && foreign_result {
                return Ok(());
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
                self.inbox.set_tasks_left(self.background.len());
                if self.parked {
                    if let Some(context) = self.parked_context {
                        context.note_tasks(self.parked_session, self.background.keys());
                    }
                }
            }
            // A turn the parked CLI starts by itself is offered to the run owner.
            if let Some(event) = self.inbox.observe_parked_frame(&frame, self.parked && !late_init) {
                self.resources.sink.commit(event).map_err(|e| e.code)?;
            }
            if self.controls.accept(&frame) {
                return Ok(());
            }
            if frame["type"] == "control_request" {
                if self.draining {
                    return Ok(());
                }
                // Whatever the CLI asks for is answered, or shown to the person,
                // only under access checked now: the loop's own check may be a
                // fraction of a second old. A parked CLI's frame just had one.
                if !self.parked {
                    self.check_now()?;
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
        if !self.collector.has_fatal_identity() {
            if let Some(session) = self.collector.session_id().filter(|s| !s.is_empty()) {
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

fn turn_collector(mut options: Value, resources: &ActorResources) -> Collector {
    options["refusalTurn"] = json!(resources.sink.send_message_uuid());
    Collector::new(options)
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
            let added_folders = config.added_folders();
            // N1-02: a resumed (or forked) session the CLI may no longer have.
            let config_resumed = config.resumes_session();
            let project_settings_trusted = args
                .windows(2)
                .any(|w| w[0] == "--setting-sources" && w[1].split(',').any(|s| s == "project"));
            // S4: a kept CLI's Stop is the actor's to carry out (native
            // interrupt, then the turn's processes); only retirement, or a turn
            // whose processes outlive the Stop, closes the whole containment.
            let mut cli = start::prepare(&resources, &inbox, start::CliStart { args: &args, overlay: None, helper: config.helper, stop: start::StopRule::OfTheCliWhenKept })
                .map_err(|e| e.code)?;
            launch_reuse::apply_tool_limit(&config.launch_options, resources.model.as_ref(), &mut cli.launch.env);
            let starts_full = config.launch_options["permissionMode"] == FULL_MODE;
            let project = ProjectFolders::new(&cli.launch.cwd, added_folders);
            let mut delete_guard = DeleteGuard::new(project, resources.model.holds_local_engine());
            let launched_model = default_model::launched(&cli.launch.env);
            let turn_scoped = cli.kept;
            inbox.set_turn_scoped(turn_scoped);
            inbox.set_confirms_stops();
            if turn_scoped {
                inbox.set_ends_cli_alone();
            }
            // The first prompt is a send: the source's fence is held from the spawn to the write.
            let mut first_prompt = Some(resources.model.hold_prompt().map_err(|e| e.code)?);
            let mut process = cli.start(&resources, "claude", &mut closure).map_err(|_| "claude_spawn_failed")?;
            // #183: the child started; a fork's announcement goes on the run.
            resources.sink.fork_point(None).map_err(|e| e.code)?;
            let mut known_secrets = config.collector_options["knownSecrets"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>();
            let mut collector = turn_collector(config.collector_options, &resources);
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
            let mut plugin_startup = PluginStartup { names: plugin.as_ref().map(|p| p.server_names.clone()).unwrap_or_default(), reported: false, notice: plugin.as_ref().and_then(|p| p.notice) };
            let mut parked_context = config.parked;
            let mut parked_session = String::new();
            // M0-8: why a parked child's binding was revoked, so its stopped
            // background work is recorded with the reason instead of vanishing.
            let mut revoked: Option<&'static str> = None;
            let mut idle = super::idle_check::IdleCheck::default();
            let mut accepts_effort = config.accepts_effort;
            let mut retained_resources: Vec<ActorResources> = Vec::new();
            let mut retained_mcp = Vec::new();
            let mut native_init: Option<String> = None;
            let mut parked_replay: Vec<String> = Vec::new();
            let mut interrupted_tail = false;
            let mut between_turns = false;
            let mut opening = TurnOpening::default();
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
            // The turn's result came in and only unread messages kept it open.
            let mut turn_already_over = false;
            let run_result = (|| -> Result<(), String> {
                // "Automatic" on a session that already ran: names the model a new
                // one would start on, before the message is written. A Stop ends the wait.
                macro_rules! follow_default_model {
                    ($limit:expr) => {
                        'follow: {
                            let mut following = match DefaultModel::ask(&mut controls, &mut process, launched_model.clone(), $limit) {
                                Ok(following) => following,
                                Err(error) => break 'follow Err(error),
                            };
                            while !inbox.retire_requested() && !inbox.stop_requested() {
                                controls.expire(Instant::now());
                                if let Err(error) = following.advance(&mut controls, &mut process) {
                                    break 'follow Err(error);
                                }
                                if following.done() {
                                    break;
                                }
                                let read = DeleteGuard::next_initialization_event(&mut process).and_then(|event| match event {
                                    Some(event) => bytes.event(event, &mut FrameIngress {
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
                                            between_turns: &mut between_turns,
                                            opening: &mut opening,
                                            process: Some(&mut process),
                                            parked,
                                            parked_context: parked_context.as_ref(),
                                            parked_session: &parked_session,
                                            draining: false,
                                            plugin: &mut plugin_startup,
                                            project_settings_trusted,
                                            checks: FrameChecks { retained: &retained_resources, revoked: &mut revoked, idle: &mut idle, denied: &mut false },
                                        }),
                                    None => Ok(()),
                                });
                                if let Err(error) = read {
                                    break 'follow Err(error);
                                }
                            }
                            Ok(())
                        }
                    };
                }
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
                                between_turns: &mut between_turns,
                                opening: &mut opening,
                                process: Some(&mut process),
                                parked,
                                parked_context: parked_context.as_ref(),
                                parked_session: &parked_session,
                                draining: false,
                                plugin: &mut plugin_startup,
                                project_settings_trusted,
                                checks: FrameChecks { retained: &retained_resources, revoked: &mut revoked, idle: &mut idle, denied: &mut false },
                            })?;
                        }
                    }
                    late_start = codevalanche_agent_process::turn_processes::LateStart::new(codevalanche_agent_process::turn_processes::clock());
                    if cancelled() {
                        return Ok(());
                    }
                } else { delete_guard.initialize_helpers(&mut controls, &mut process)?; }
                if config_resumed && resources.model.facts().choice.is_native_default() {
                    follow_default_model!(default_model::WHILE_STARTING)?;
                    if inbox.retire_requested() || inbox.stop_requested() {
                        return Ok(());
                    }
                    late_start = codevalanche_agent_process::turn_processes::LateStart::new(codevalanche_agent_process::turn_processes::clock());
                }
                // The start may have waited seconds for the CLI. The loop's own
                // check follows from this one.
                super::claude_held::checks(&inbox, &mut revoked, || idle.check_open_turn(&resources, &retained_resources))?;
                write(&mut process, &config.initial_input)?;
                resources.sink.turn_input_written();
                if let Some(material)=&resources.accepted_material {material.claude_input_written(&config.initial_input,resources.sink.as_ref()).map_err(|e|e.code)?;}
                drop(first_prompt.take());
                loop {
                    if inbox.retire_requested() {
                        break;
                    }
                    if parked || inbox.stop_requested() {
                        delete_guard.cancel_live();
                    }
                    let stopping = inbox.stop_requested(); // Read once: a later Stop is the next round's, whole.
                    if stopping && !parked {
                        // Asked back before the interrupt: Claude would start what it has not read by itself.
                        controls.withdrawal.begin(collector.unread_steers(), Instant::now(), |frame| write(&mut process, frame))?;
                    }
                    let given_back = controls.withdrawal.take();
                    turn_already_over |= !given_back.is_empty() && take_back(given_back, &flow, &mut collector, &mut emitted, &resources)?;
                    let asking_back = !parked && controls.withdrawal.waits(Instant::now());
                    if stopping && turn_scoped && !turn_stopped && !asking_back {
                        // n10 NATIV: Stop is the CLI's own interrupt, nothing
                        // more; the CLI and what the agent started stay.
                        turn_stopped = true;
                        if !parked {
                            controls.interrupt(&inbox, |frame| write(&mut process, frame))?;
                        }
                    }
                    if stopping && !parked && !asking_back {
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
                        parked_session = collector.session_id().unwrap_or("").to_owned();
                        if let Some(context) = &parked_context {
                            context.note_tasks(&parked_session, background.keys());
                        }
                        route_mcp(mcp.as_ref(), &retained_mcp, None);
                        parked = true;
                        opening.stopped_init = between_turns || native_init.is_none();
                        between_turns = true;
                        // RV1 P1: before the CLI wrote the result just read, not the read.
                        parked_at = late_start.last_empty();
                        parked_turn_read = None;
                        // The interrupt was written to an open turn: its tail
                        // (ending in its `result`) is still to come. A turn
                        // whose result is already in owes nothing (RV1 G1).
                        interrupted_tail = stop_leaves_a_tail(collector.has_terminal_outcome() || turn_already_over);
                        inbox.set_retained(true);
                        let mut result = collector.snapshot();
                        if let Some(fields) = result.as_object_mut() {
                            fields.remove("observedReply");
                        }
                        private_result(&resources, &inbox, &result, true, &known_secrets)?;
                        // The run ended: its plugin files go, as the incumbent's cleanup.
                        drop(plugin.take());
                        resources.sink.commit(json!({"kind":"actor_parked","sessionId":parked_session,"taskCount":background.len(),"reason":"foreground_stopped","answer":result["answer"],"answerComplete":result["success"]==true,"result":result})).map_err(|e|e.code)?;
                    }
                    if parked {
                        // N10: the interrupt written is not the turn ended.
                        inbox.set_stop_open(interrupted_tail);
                        if interrupted_tail && controls.interrupt_ignored(Instant::now()) {
                            break;
                        }
                    }
                    let quiet = parked && !interrupted_tail && background.is_empty() && pending.is_empty()
                        && controls.idle() && delete_guard.idle() && !inbox.harness_turn_holds()
                        && !inbox.parked_turn_started() && !inbox.stop_requested()
                        && flow.borrow().pending_follow_ups() == 0 && !flow.borrow().ack_pending();
                    let checked = super::claude_held::checks(&inbox, &mut revoked, || {
                        // A switch to Full access that still waits for its hook is
                        // written below, so it takes a full check like any command.
                        if parked || !delete_guard.idle() {
                            idle.check_all(&resources, &retained_resources, quiet)
                        } else {
                            idle.check_open_turn(&resources, &retained_resources)
                        }
                    });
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
                        if let Err(reason) = super::claude_held::checks(&inbox, &mut revoked, || idle.check_now(&resources, &retained_resources)) {
                            let refused = if parked { "retained_cli_check_failed" } else { "actor_closed" };
                            let _ = message.reply.try_send(ControlReply::Refused(refused.into()));
                            if parked {
                                owned_idle::hold_background_after_failed_check(&inbox, &mut process);
                            }
                            return Err(reason);
                        }
                        match message.command {
                            ControlCommand::CodexHandoff(_) | ControlCommand::TurnHandoff(_) => {
                                let _ = message.reply.try_send(ControlReply::Refused("provider_handoff_unsupported".into()));
                            }
                            ControlCommand::ClaudeHandoff(handoff) => {
                                let same_choice = handoff.resources.model.facts().choice == resources.model.facts().choice;
                                if parked && same_choice && pending.is_empty() && !handoff.initial_input.is_null()
                                    && resources.model.facts().choice.is_native_default()
                                {
                                    if let Err(reason) = follow_default_model!(default_model::WHILE_KEPT) {
                                        let _ = message.reply.try_send(ControlReply::Refused("retained_cli_check_failed".into()));
                                        return Err(reason);
                                    }
                                }
                                // A turn the CLI started by itself may already wait on a
                                // request; its adopting run receives it (Node replays it).
                                if !parked
                                    || (!pending.is_empty() && !handoff.initial_input.is_null())
                                    || !same_choice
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
                                turn_already_over = false;
                                controls.withdrawal.next_turn();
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
                                collector = if already_started || !parked_replay.is_empty() {
                                    Collector::new(handoff.collector_options)
                                } else {
                                    turn_collector(handoff.collector_options, &resources)
                                };
                                controls.command_output.clear();
                                // Replay the actual captured init, never a synthesized
                                // identity frame, before an adopted process's later output.
                                if let Some(init) = &native_init {
                                    collector.ingest_stdout(init);
                                }
                                // A turn the CLI began and ended by itself while parked is
                                // not the answer to this run's own message.
                                if !already_started && between_turns {
                                    parked_replay.clear();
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
                                // Past here an init opens this run's turn: skipping one
                                // the stopped turn never sent would lose the answer.
                                opening = TurnOpening::default();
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
                                let written = controls.withdrawal.write(&message_id, |uuid| {
                                    let line = codevalanche_claude_adapter::steered_message_line(&text, uuid);
                                    process.write(line.as_bytes())
                                });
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
                                let delivered = commit_events(collector.events(), &mut emitted, resources.sink.as_ref())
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
                            super::claude_held::checks(&inbox, &mut revoked, || idle.check_now(&resources, &retained_resources))?;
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
                                    between_turns: &mut between_turns,
                                    opening: &mut opening,
                                    process: Some(&mut process),
                                    parked,
                                    parked_context: parked_context.as_ref(),
                                    parked_session: &parked_session,
                                    draining: false,
                                    plugin: &mut plugin_startup,
                                    project_settings_trusted,
                                    checks: FrameChecks { retained: &retained_resources, revoked: &mut revoked, idle: &mut idle, denied: &mut denied },
                                },
                                |frames| {
                                    if !frames.parked { return Ok(true); }
                                    frames.check_now().map(|()| true)
                                },
                            );
                            if denied && parked {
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
                    if collector.background_hold_pending() {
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
                    // This runs for every piece of the answer: nothing here may copy
                    // the turn so far (`Collector::snapshot`), or a long turn costs
                    // more with every piece it writes.
                    if turn_began.is_none() && collector.session_id().is_some_and(|s| !s.is_empty()) {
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
                        .store(collector.succeeded(), Ordering::Release);
                    commit_events(collector.events(), &mut emitted, resources.sink.as_ref())?;
                    if collector.has_fatal_projection() {
                        return Err("claude_projection_refused".into());
                    }
                    if collector.has_terminal_outcome() && !parked {
                        let tasks = collector.live_background_tasks();
                        // 1.1.69.4 P0b: a turn that ended in an error (an API
                        // refusal, run_892) is over; parked, its run would
                        // never settle and the Studio would say "Working".
                        if tasks.is_empty() && (!resources.sink.retain_idle_process() || !collector.succeeded()) {
                            break;
                        }
                        let snapshot = collector.snapshot();
                        background = tasks.iter().filter_map(background_task).collect();
                        inbox.set_tasks_left(background.len());
                        route_mcp(mcp.as_ref(), &retained_mcp, None);
                        private_result(&resources, &inbox, &snapshot, false, &known_secrets)?;
                        drop(plugin.take());
                        parked_session = snapshot["sessionId"].as_str().unwrap_or("").to_owned();
                        if let Some(context) = &parked_context {
                            context.note_tasks(&parked_session, background.keys());
                        }
                        parked = true;
                        between_turns = true;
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
                let mut denied = false;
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
                    between_turns: &mut between_turns,
                    opening: &mut opening,
                    process: None,
                    parked,
                    parked_context: parked_context.as_ref(),
                    parked_session: &parked_session,
                    draining: true,
                    plugin: &mut plugin_startup,
                    project_settings_trusted,
                    checks: FrameChecks { retained: &retained_resources, revoked: &mut revoked, idle: &mut idle, denied: &mut denied },
                };
                let mut check_tail = |frames: &mut FrameIngress<'_>| {
                    if !frames.parked { return Ok(true); }
                    Ok(frames.checks.revoked.is_none() && frames.check_now().is_ok())
                };
                for event in tail {
                    if let ProcessEvent::Exit(code) = &event {
                        native_exit = Some(*code);
                    }
                    bytes.receive(event, &mut ingress, &mut check_tail)?;
                }
                bytes.finish(&mut ingress, check_tail)?;
                opening.explain_end(!parked && between_turns, &mut collector);
                collector.finalize_with_native_exit(native_exit);
                // Claude closed without answering about these, and its last output
                // does not show them read: nobody else can bring them back.
                let unread = collector.unread_steers();
                let mut given_back = controls.withdrawal.take();
                given_back.extend(controls.withdrawal.unanswered().into_iter().filter(|id| unread.contains(id)));
                take_back(given_back, &flow, &mut collector, &mut emitted, &resources)?;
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
                commit_events(collector.events(), &mut emitted, resources.sink.as_ref())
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
            } else if holding {
                closure = process.stop().is_ok() && process.closure_confirmed();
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
#[path = "claude_result_commit_tests.rs"]
mod result_commit_tests;

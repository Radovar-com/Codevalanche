//! Native app-server actor. Session owns all framing and opaque request IDs.
use super::{
    codex_continuation::CONTINUATION_INPUT,
    codex_local::{self, Continue, Local},
    controls::*,
    *,
};
use codevalanche_codex_adapter::{CodexEventAdapter, ImageStoreResult, Session};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{atomic::Ordering, mpsc},
    time::{Duration, Instant},
};
mod permissions;
use permissions::{catalog_cursor, observed_permission_report};
pub use permissions::restated_approval;

pub enum ThreadAction {
    Start(Value),
    Resume(Value),
    Fork(Value),
}
pub type ImageStoreFactory = Box<dyn FnOnce() -> Box<dyn FnMut(&str) -> ImageStoreResult> + Send>;
#[derive(Default)]
pub struct CodexStartup {
    pub api_key: Option<String>,
    pub discover_permissions: bool,
    pub read_personal_config: bool,
    pub fork_fallback_tools: Vec<Value>,
    /// L5h: a managed local engine run's prompt estimate, which its prefill
    /// wait names (`None`: not such a run, or no estimate).
    pub local_prompt_tokens: Option<u64>,
    /// A resumed thread the app-server no longer knows (`thread_not_found`)
    /// starts a thread of its own and carries the recent conversation as
    /// handoff context (`codexCliRunThread.ts` `freshOnMissing`).
    pub fresh_on_missing: Option<FreshThread>,
}
/// What replaces a missing resumed thread: its `thread/start` parameters and
/// the first turn, which now carries the handoff context.
pub struct FreshThread {
    pub run_id: String,
    pub params: Value,
    /// The first turn's text (history context before the person's words) and
    /// the files of the person's own message.
    pub prompt: String,
    pub attachments: Vec<crate::runtime::native_plans::NativeAttachment>,
    /// The earlier accepted files the history selects, copied only now.
    pub materials: Option<crate::runtime::native_plans::FreshMaterials>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CodexOperation {
    Turn,
    Compact,
}
pub struct CodexRun {
    pub startup: CodexStartup,
    pub operation: CodexOperation,
    pub helper: PathBuf,
    pub args: Vec<String>,
    pub initialize: Value,
    pub thread: ThreadAction,
    pub turn: Value,
    pub known_secrets: Vec<String>,
    pub base_time_ms: i64,
    pub image_store: ImageStoreFactory,
    /// The person's plugins on this launch (`runtime::plugin_launch`): the
    /// servers it passed and its private broker configs, removed with the run.
    pub plugin: Option<crate::runtime::plugin_launch::PluginRun>,
}
struct PendingSteer {
    turn: String,
    client_message_id: String,
    deadline: Instant,
    reply: Option<mpsc::SyncSender<ControlReply>>,
}
#[derive(Clone, PartialEq, Eq)]
pub struct CodexReuseKey {
    transport: Value,
    plugins: Option<crate::runtime::plugin_launch::CodexPluginReuse>,
}
impl CodexRun {
    pub fn reuse_key(&self) -> CodexReuseKey {
        let mut params = match &self.thread {
            ThreadAction::Start(v) | ThreadAction::Resume(v) | ThreadAction::Fork(v) => v.clone(),
        };
        let mut plugins = None;
        if let Some(params) = params.as_object_mut() {
            for field in [
                "threadId",
                "excludeTurns",
                "lastTurnId",
                "ephemeral",
                "model",
                "permissions",
                "approvalPolicy",
                "approvalsReviewer",
                "dynamicTools",
            ] {
                params.remove(field);
            }
            let had_config = params.contains_key("config");
            let mut config = params.remove("config").unwrap_or_else(|| json!({}));
            if let Some(fields) = config.as_object_mut() {
                // Only the private producer proof can normalize its exact
                // per-run MCP broker projection. Other configuration remains.
                plugins = self
                    .plugin
                    .as_ref()
                    .and_then(|plugin| plugin.codex_reuse_key(fields));
                // Generated elevated setup belongs to sandboxed turns; the
                // new native permission profile controls each turn's sandbox.
                if fields
                    .get("windows.sandbox")
                    .is_some_and(|value| value == "elevated")
                {
                    fields.remove("windows.sandbox");
                }
                if !fields.is_empty() {
                    params.insert("config".into(), config);
                }
            } else if had_config {
                params.insert("config".into(), config);
            }
        }
        CodexReuseKey {
            transport: serde_json::json!({"helper":self.helper,"args":self.args,"initialize":self.initialize,"threadConfig":params,"dynamicTools":self.startup.fork_fallback_tools,"deleteGuard":codex_delete_guard::workspace(self)}),
            plugins,
        }
    }
    pub fn resumed_thread(&self) -> Option<&str> {
        match &self.thread {
            ThreadAction::Resume(value) => value["threadId"].as_str().filter(|id| !id.is_empty()),
            _ => None,
        }
    }
}
pub struct CodexHandoff {
    pub resources: ActorResources,
    pub authority: Box<dyn super::parked::RetainedHandoffAuthority>,
    pub config: CodexRun,
}
// An interrupt response can arrive while parked or on a newer turn.
// Only inspect already decoded responses for the exact interrupt IDs. Never
// pump the process, wait for an answer or infer refusal from session disposal.
#[derive(Default)]
struct InterruptReplies(std::collections::VecDeque<(u64, stop_id::Trace)>);

impl InterruptReplies {
    fn sent(&mut self, id: u64, trace: stop_id::Trace) {
        if self.0.len() == 8 {
            self.0.pop_front();
        }
        self.0.push_back((id, trace));
    }

    fn observe(&mut self, session: &mut Session) {
        self.0.retain(|(id, trace)| {
            match session.take_response(*id) {
                None => return true,
                Some(Ok(_)) => trace.reply("codex", "turn/interrupt", "accepted"),
                Some(Err(e)) if e.code == "request_failed" => trace.reply("codex", "turn/interrupt", "refused"),
                Some(Err(_)) => {}
            }
            false
        });
    }
}

struct TurnEnd {
    result: Result<(), String>,
    thread: String,
    retain: bool,
    /// S4: the turn was stopped, its processes ended and the CLI kept.
    stopped_clean: bool,
    answer: Value,
    plugin: Option<crate::runtime::plugin_launch::PluginRun>,
}
type Adoption = (
    Box<dyn super::parked::RetainedHandoffAuthority>,
    mpsc::SyncSender<ControlReply>,
);
#[derive(Clone, Copy)]
enum FailurePhase {
    Spawn, Authority, PromptHold, AdoptionTransfer, SendRequest, StartupResponse, Event, Turn, Dispose,
}
impl FailurePhase {
    fn name(self) -> &'static str {
        match self {
            Self::Spawn => "spawn", Self::Authority => "authority", Self::PromptHold => "prompt_hold",
            Self::AdoptionTransfer => "adoption_transfer", Self::SendRequest => "send_request",
            Self::StartupResponse => "startup_response", Self::Event => "event", Self::Turn => "turn",
            Self::Dispose => "dispose",
        }
    }
}
fn failure_diagnostic(resources: &ActorResources, phase: FailurePhase, cleanup: bool, code: &str) {
    // Local machine codes only. Never persist a provider message, launch
    // material, path or credential accidentally returned as an actor failure.
    let safe = code.len() <= 96
        && code.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && code.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && (code.contains('_') || matches!(code, "timeout" | "cancelled" | "disconnected"))
        && !["sk_", "ghp_", "github_pat_", "xoxb_", "xapp_"].iter().any(|prefix| code.starts_with(prefix));
    let content = json!({"format":"codevalanche.codex_actor_failure.v1", "phase":phase.name(),
        "role":if cleanup {"cleanup"} else {"primary"},
        "code":if safe {code} else {"actor_failure_redacted"}}).to_string();
    // Best effort diagnostic evidence must not change the failure verdict.
    let _ = resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"diagnostic","content":content}}));
}
/// The code a failed turn ends with. f105 (pas 2, lot 3, 20 Nov 2026): a turn
/// the provider refused in words files those words beside its code, so the
/// person reads why ("The run failed: Expected … (HTTP 400).") instead of "The
/// run ended without producing an answer". Known secrets never leave with them.
fn file_turn_failure(resources: &ActorResources, rate_limited: bool, refusal: Option<&Value>, turn: &Value, known: &[String]) -> String {
    let code = crate::provider_routes::codex_frame::turn_failure(rate_limited, turn);
    if code == "codex_native_turn_failed" {
        if let Some(sentence) = crate::provider_routes::codex_frame::refusal_sentence(refusal, turn) {
            let sentence = codevalanche_agent_process::redaction::owner(&sentence, known);
            // Best effort: the reason must never change the failure verdict.
            let _ = resources.sink.commit(json!({"kind":"failure_detail","code":code,"message":sentence}));
        }
    }
    code.into()
}
pub fn spawn(resources: ActorResources, config: CodexRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut journal = super::queued_sink::QueuedSink::new(resources.sink.clone());
        let mut resources = ActorResources {
            sink: journal.clone(),
            ..resources
        };
        let mut closure = true;
        let result = (|| -> Result<(), String> {
            resources.assert_current().map_err(|e| e.code)?;
            resources.model.admit_turn().map_err(|e| e.code)?;
            let key = config.reuse_key();
            // S4: a retained CLI's Stop is the actor's to carry out (the
            // native interrupt, then the turn's processes); only retirement,
            // or a turn whose processes outlive the Stop, closes the Job.
            let turn_scoped = resources.sink.retain_idle_process();
            inbox.set_turn_scoped(turn_scoped);
            let mut session = start_session(&resources, &config, &inbox, turn_scoped, &mut closure)?;
            resources.sink.turn_start_step("cli_spawned");
            // A CLI that never answers `initialize` is started again once,
            // before anything reached the model (the usual way to rebuild a
            // shared session); a second silence is the run's failure.
            let mut initialized = false;
            for attempt in 0..2 {
                let failure = match initialize_handshake(&resources, &mut session, &config, &inbox) {
                    Ok(Handshake::Ready) => {
                        initialized = true;
                        break;
                    }
                    Ok(Handshake::Stopped) => break,
                    Ok(Handshake::TimedOut) => "codex_startup_timeout".to_owned(),
                    Err(error) => error,
                };
                // The silent (or failed) CLI is closed the way a run's end
                // closes it: its Job, not only the handle.
                let disposed = session.dispose();
                closure = session.closure_confirmed();
                if let Err(error) = &disposed {
                    failure_diagnostic(&resources, FailurePhase::Dispose, true, &error.code);
                }
                if failure != "codex_startup_timeout"
                    || attempt == 1
                    || disposed.is_err()
                    || !closure
                    || inbox.stop_requested()
                    || inbox.retire_requested()
                {
                    return Err(failure);
                }
                resources.sink.turn_start_step("cli_respawned_after_initialize_timeout");
                session = start_session(&resources, &config, &inbox, turn_scoped, &mut closure)?;
            }
            let mut config = config;
            let mut thread = None::<String>;
            let mut adoption = None::<Adoption>;
            let mut retained_resources = Vec::<ActorResources>::new();
            let mut retained_plugins = Vec::new();
            let mut interrupts = InterruptReplies::default();
            // S4: when the current turn began, on the process-creation clock.
            let mut turn_began: Option<codevalanche_agent_process::turn_processes::TurnBegan> = None;
            let outcome = loop {
                let completed = match drive_turn(
                    &resources,
                    config,
                    &journal,
                    &mut session,
                    &inbox,
                    thread.as_deref(),
                    adoption.take(),
                    &mut turn_began,
                    std::mem::take(&mut initialized),
                    &mut interrupts,
                ) {
                    Ok(completed) => completed,
                    Err(error) => break Err(error),
                };
                if let Some(plugin) = completed.plugin {
                    retained_plugins.push(plugin);
                }
                if !completed.retain {
                    break completed.result;
                }
                let current_thread = completed.thread;
                // S4.4: a normal end stops nothing; what the turn left running
                // is counted, for the task's facts.
                if turn_scoped && !completed.stopped_clean {
                    let left = turn_began.and_then(|since| {
                        session
                            .turn_processes(since, Duration::from_millis(500))
                            .ok()
                            .flatten()
                            .map(|(_, left)| left)
                    });
                    inbox.set_turn_processes_left(left);
                }
                let mut stop_consumed = completed.stopped_clean;
                inbox.set_retained(true);
                if let Err(error) = resources.sink.commit(json!({"kind":"actor_parked","sessionId":current_thread,"taskCount":0,"answer":completed.answer,"answerComplete":!completed.stopped_clean,"result":{"liveTasks":[]}})) {
                    break Err(error.code);
                }
                let next=(||->Result<Option<(Box<CodexHandoff>,mpsc::SyncSender<ControlReply>)>,String>{
                    let mut idle = super::idle_check::IdleCheck::default();
                    loop {
                        interrupts.observe(&mut session);
                        if inbox.retire_requested() { break; }
                        if inbox.stop_requested() && !stop_consumed {
                            // n10 NATIV: a Stop after the turn answered ends
                            // nothing; the CLI stays. A session-wide Stop ends it.
                            if !turn_scoped { break; }
                            stop_consumed = true;
                            continue;
                        }
                        // COR-R2: a kept app-server that exited (crash, kill,
                        // its own exit after an interrupt) takes no more turns;
                        // only its Job is held. The runtime starts a fresh CLI
                        // that resumes the same thread instead of handing it one.
                        if session.child_exit_code().is_some() { inbox.set_cli_ended(); }
                        idle.check_all(
                            &resources,
                            &retained_resources,
                            interrupts.0.is_empty() && session.child_exit_code().is_none(),
                        ).map_err(|(_, e)| e.code)?;
                        while let Ok(message)=inbox.commands.try_recv(){
                            if let Err(e) = idle.wake_all(&resources, &retained_resources) {
                                let _ = message.reply.try_send(ControlReply::Refused(e.code.clone()));
                                return Err(e.code);
                            }
                            if let ControlCommand::CodexHandoff(handoff)=message.command{
                                if session.child_exit_code().is_some() {
                                    inbox.set_cli_ended();
                                    let _=message.reply.try_send(ControlReply::Refused("retained_child_transport_closed".into()));continue;
                                }
                                if let Err(error)=codex_delete_guard::admit_handoff(&handoff, &current_thread, &key, &resources){
                                    let _=message.reply.try_send(ControlReply::Refused(error));continue;
                                }
                                journal.finish_turn().map_err(|e|e.code)?;
                                return Ok(Some((handoff,message.reply)));
                            }else{let _=message.reply.try_send(ControlReply::NextTurn);}
                        }
                        match session.poll_parked(Duration::from_millis(25)){
                            Ok(())=>idle.wake_all(&resources, &retained_resources).map_err(|e|e.code)?,
                            Err(error)if error.code=="timeout"=>idle.timeout(),
                            Err(_)if session.child_exit_code().is_some()=>std::thread::sleep(Duration::from_millis(25)),
                            Err(_)=>break,
                        }
                    }
                    Ok(None)
                })();
                inbox.set_retained(false);
                match next {
                    Ok(Some((handoff, reply))) => {
                        let CodexHandoff {
                            resources: next_resources,
                            authority,
                            config: next_config,
                        } = *handoff;
                        let next_journal =
                            super::queued_sink::QueuedSink::new(next_resources.sink.clone());
                        let old_resources = std::mem::replace(
                            &mut resources,
                            ActorResources {
                                sink: next_journal.clone(),
                                ..next_resources
                            },
                        );
                        old_resources.model.release_local_engine();
                        retained_resources.push(old_resources);
                        journal = next_journal;
                        config = next_config;
                        thread = Some(current_thread);
                        adoption = Some((authority, reply));
                        inbox.adopted();
                    }
                    Ok(None) => break completed.result,
                    Err(error) => break Err(error),
                }
            };
            let disposed = session.dispose();
            closure = session.closure_confirmed();
            if let Err(error) = &disposed {
                failure_diagnostic(&resources, FailurePhase::Dispose, true, &error.code);
            }
            let outcome = outcome.and(disposed.map_err(|e| e.code));
            drop(retained_plugins);
            drop(retained_resources);
            outcome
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
/// Starts the CLI with fresh launch material (a credential may have rotated)
/// and a fresh runner from the inbox. `closure` keeps its old meaning: true
/// only when a failed start surely left nothing running.
fn start_session(
    resources: &ActorResources,
    config: &CodexRun,
    inbox: &ActorInbox,
    turn_scoped: bool,
    closure: &mut bool,
) -> Result<Session, String> {
    let launch = resources
        .model
        .launch_material(&codex_delete_guard::launch_args(config)?)
        .map_err(|e| e.code)?
        .into_launch(config.helper.clone());
    let runner = if turn_scoped {
        inbox.runner_deferring_stop(resources.runner.clone())
    } else {
        inbox.runner_with_owned_stop(resources.runner.clone(), false)
    };
    let session = if resources.sink.retain_idle_process() {
        Session::spawn_with_helper_runner_retaining_children(launch, true, runner, resources.setup_gate())
    } else {
        Session::spawn_with_helper_runner(launch, true, runner, resources.setup_gate())
    }
    .map_err(|e| {
        *closure = e.code != codevalanche_codex_adapter::PROCESS_CLOSURE_UNCONFIRMED;
        failure_diagnostic(resources, FailurePhase::Spawn, false, &e.code);
        e.code
    })?;
    *closure = false;
    Ok(session)
}
enum Handshake {
    Ready,
    TimedOut,
    /// Stop or retirement came first; the turn's own loop carries it out.
    Stopped,
}
/// Startup stages answer within 15 s. Debug builds (the tests) may shorten
/// it with `CODEVALANCHE_TEST_CODEX_STARTUP_MS`; a release build cannot.
fn startup_deadline() -> Duration {
    #[cfg(debug_assertions)]
    if let Some(ms) = std::env::var("CODEVALANCHE_TEST_CODEX_STARTUP_MS").ok().and_then(|v| v.parse().ok()) {
        return Duration::from_millis(ms);
    }
    Duration::from_secs(15)
}
/// Protocol metadata only; never the vendor's raw response, account
/// information, prompt or environment.
fn startup_failure_evidence(resources: &ActorResources, error: &codevalanche_codex_adapter::AdapterError) {
    let bounded = |value: Option<&str>| value.map(|v| v.chars().take(96).collect::<String>());
    let details = json!({
        "code": error.code.chars().take(96).collect::<String>(),
        "requestMethod": bounded(error.request_method.as_deref()),
        "startupPhase": bounded(error.startup_phase.as_deref()),
        "protocolErrorCode": error.protocol_error_code,
        "requestErrorKind": bounded(error.request_error_kind.as_deref()),
    });
    resources.model.trace("native.startup_failed", details.clone());
    let mut diagnostic = details;
    diagnostic["format"] = json!("codevalanche.codex_startup_failure.v1");
    // The official route has no model trace engine. The run sink
    // binds this safe metadata to its current tool identity.
    let _ = resources.sink.commit(json!({"kind":"evidence","entry":{
        "kind":"diagnostic", "content":diagnostic.to_string()
    }}));
}
/// `initialize` and `initialized`, with the startup deadline. Everything else
/// the CLI writes meanwhile stays queued for the turn.
fn initialize_handshake(
    resources: &ActorResources,
    session: &mut Session,
    config: &CodexRun,
    inbox: &ActorInbox,
) -> Result<Handshake, String> {
    if inbox.stop_requested() || inbox.retire_requested() {
        return Ok(Handshake::Stopped);
    }
    let id = session.send_request("initialize", config.initialize.clone()).map_err(|e| e.code)?;
    let deadline = Instant::now() + startup_deadline();
    loop {
        if inbox.stop_requested() || inbox.retire_requested() {
            return Ok(Handshake::Stopped);
        }
        resources.assert_current().map_err(|e| e.code)?;
        if let Some(response) = session.take_response(id) {
            let response = response.map_err(|error| {
                startup_failure_evidence(resources, &error);
                error.code
            })?;
            if !response["userAgent"].is_string() {
                return Err("codex_cli_initialize_contract_invalid".into());
            }
            session.notify("initialized").map_err(|e| e.code)?;
            return codex_delete_guard::verify(config, session, startup_deadline()).map(|()| Handshake::Ready);
        }
        if Instant::now() >= deadline {
            return Ok(Handshake::TimedOut);
        }
        match session.wait(Duration::from_millis(10)) {
            Ok(()) => {}
            Err(error) if error.code == "timeout" => {}
            Err(error) => {
                // A closed CLI answers its pending request with an error; read it.
                if let Some(Err(error)) = session.take_response(id) {
                    startup_failure_evidence(resources, &error);
                    return Err(error.code);
                }
                return Err(error.code);
            }
        }
    }
}
fn drive_turn(
    resources: &ActorResources,
    config: CodexRun,
    journal: &std::sync::Arc<super::queued_sink::QueuedSink>,
    session: &mut Session,
    inbox: &ActorInbox,
    existing_thread: Option<&str>,
    mut adoption: Option<Adoption>,
    turn_began: &mut Option<codevalanche_agent_process::turn_processes::TurnBegan>,
    initialized: bool,
    interrupts: &mut InterruptReplies,
) -> Result<TurnEnd, String> {
    *turn_began = None;
    let mut stop_seen: Option<Instant> = None;
    // Projectors contain Rc state; they are constructed and remain on this thread.
    let facts = resources.model.facts();
    let mut known_secrets = config.known_secrets;
    if let Some(key) = &config.startup.api_key {
        known_secrets.push(key.clone());
    }
    let safe_known = known_secrets.clone();
    let mut projector = CodexEventAdapter::new(
        &facts.choice.model_id,
        &facts.choice.connection_id,
        known_secrets,
        config.base_time_ms,
    );
    projector.set_image_store((config.image_store)());
    if existing_thread.is_some_and(|id| !id.is_empty()) {
        projector.set_thread_id(existing_thread.unwrap());
    }
    // Audit B, D1/D4: a server the Plugins page passed that failed or
    // wants a sign-in is said once on the run's timeline.
    let plugin = config.plugin;
    let plugin_names = plugin
        .as_ref()
        .map(|p| p.server_names.clone())
        .unwrap_or_default();
    let mut plugin_reported: std::collections::BTreeSet<String> = Default::default();
    // S4 (RV1 F2): the MCP servers the CLI starts (after `thread/start`,
    // so often after the turn began) are the CLI's, not the turn's. Until each
    // reports it is up, the turn's start moves past it, as long as the turn has
    // not started a tool yet; a server starting beside a running tool cannot be
    // told apart from the turn's processes, so that turn's Stop closes the
    // whole containment instead (S4.2) and the next turn resumes in a new CLI.
    let mut mcp_starting: std::collections::BTreeSet<String> = Default::default();
    let mut turn_tool_started = false;
    let mut mcp_beside_tool = false;
    // Sol #24 (S24-S4-01): the last moment the session's queue was surely
    // empty, for a start this loop learns by reading (a server's ready).
    let mut late_start = codevalanche_agent_process::turn_processes::LateStart::new(codevalanche_agent_process::turn_processes::clock());
    // L5h: a managed local engine run's own telemetry, window and continuation.
    let mut local = Local::new(&resources, config.startup.local_prompt_tokens);
    if let Some(context) = resources.model.local_engine_context() {
        projector
            .set_local_engine_context(context.effective_window_tokens, context.max_window_tokens);
    }
    if let Some(local) = &local {
        local.start_progress(&resources);
    }
    let turn_template = config.turn.clone();
    let mut continuation_stage = None::<usize>;
    let started = Instant::now();
    let mut thread = existing_thread.unwrap_or("").to_owned();
    let mut turn = String::new();
    let mut quota_windows = None;
    let mut quota_refused = false;
    let mut model_work_observed = false;
    let mut steering_sent = false;
    let mut server_requests: BTreeMap<String, Value> = BTreeMap::new();
    let mut steering: BTreeMap<u64, PendingSteer> = BTreeMap::new();
    let mut subagent_requests: BTreeMap<u64, (Instant, std::sync::mpsc::SyncSender<ControlReply>)> =
        BTreeMap::new();
    let (thread_method, thread_params) = match config.thread {
        ThreadAction::Start(v) => ("thread/start", v),
        ThreadAction::Resume(v) => ("thread/resume", v),
        ThreadAction::Fork(v) => ("thread/fork", v),
    };
    let mut failure_phase = FailurePhase::Turn;
    let mut run_result = (|| -> Result<(), String> {
        // Startup is bounded; turn/start and productive work deliberately are not.
        let permission = thread_params["permissions"].as_str().map(str::to_owned);
        let requested_thread = thread_params["threadId"].as_str().map(str::to_owned);
        let mut personal_config = Value::Null;
        let mut permission_pages = 0;
        let mut stages = vec![];
        if existing_thread.is_none() && !initialized {
            stages.push(("initialize", config.initialize));
        }
        let mut fresh_on_missing = config.startup.fresh_on_missing;
        let api_login = config.startup.api_key.is_some();
        if let Some(key) = config.startup.api_key.filter(|_| existing_thread.is_none()) {
            stages.push(("account/login/start", json!({"type":"apiKey","apiKey":key})));
        }
        if existing_thread.is_none() {
            stages.push(("account/read", json!({"refreshToken":false})));
        }
        if config.startup.discover_permissions && permission.is_some() {
            stages.push((
                "permissionProfile/list",
                json!({"cwd":thread_params["cwd"],"limit":100}),
            ));
        }
        if config.startup.read_personal_config && existing_thread.is_none() {
            stages.push(("config/read", json!({"cwd":thread_params["cwd"]})));
        }
        if existing_thread.is_none() {
            // n10-NATIV: the MCP servers load as Codex CLI loads them; the
            // approval policy of the mode the owner chose governs.
            stages.push((thread_method, thread_params.clone()));
        }
        stages.push((
            if config.operation == CodexOperation::Compact {
                "thread/compact/start"
            } else {
                "turn/start"
            },
            config.turn,
        ));
        let mut compact_item = None::<String>;
        let mut compact_item_completed = false;
        let mut provider_rate_limited = false; // a non-retrying 429 names the failed turn
        let mut provider_refusal: Option<Value> = None; // f105: the last non-retrying error, for its words
        let mut stage = 0usize;
        let mut pending: Option<(u64, Option<Instant>)> = None;
        let mut fork_refused: Option<&str> = None;
        let mut terminal = false;
        let mut attachment_outcome_emitted = false;
        loop {
            if inbox.stop_requested() || inbox.retire_requested() {
                stop_seen = Some(Instant::now());
                if !thread.is_empty() && !turn.is_empty() {
                    let sent = session.send_request("turn/interrupt", json!({
                        "threadId": thread, "turnId": turn
                    }));
                    if let Some(trace) = inbox.stop_trace() {
                        trace.written("codex", "turn/interrupt", sent.is_ok());
                        if let Ok(id) = sent {
                            interrupts.sent(id, trace);
                        }
                    }
                } else if let Some(trace) = inbox.stop_trace() {
                    trace.provider("codex", "turn/interrupt", "no_target");
                }
                break;
            }
            interrupts.observe(session);
            failure_phase = FailurePhase::Authority;
            resources.assert_current().map_err(|e| e.code)?;
            if stage < stages.len() && pending.is_none() {
                let (method, params) = &stages[stage];
                let mut params = params.clone();
                if *method == "turn/start" || *method == "thread/compact/start" {
                    params["threadId"] = json!(thread);
                }
                // `managedGuard.send`: the turn is requested under the source's fence.
                failure_phase = FailurePhase::PromptHold;
                let _sending = if matches!(*method, "turn/start" | "thread/compact/start") {
                    resources.model.hold_prompt().map_err(|e| e.code)?
                } else {
                    crate::ports::PromptHold::none()
                };
                let transferred = if matches!(*method, "turn/start" | "thread/compact/start") {
                    if let Some((authority, _)) = adoption.as_ref() {
                        failure_phase = FailurePhase::AdoptionTransfer;
                        Some(authority.transfer().map_err(|error| error.code)?)
                    } else {
                        None
                    }
                } else {
                    None
                };
                if transferred.is_some() {
                    failure_phase = FailurePhase::Authority;
                    resources
                        .model
                        .assert_current()
                        .map_err(|error| error.code)?;
                }
                failure_phase = FailurePhase::SendRequest;
                if turn_began.is_none() && matches!(*method, "turn/start" | "thread/compact/start") {
                    // n10 H3.1: Codex has the turn (a kept app-server, or one just started).
                    resources.sink.process_started();
                    // S4: the turn begins when it is requested; what the CLI
                    // started before (its startup servers) is not the turn's.
                    let start = codevalanche_agent_process::turn_processes::turn_start();
                    *turn_began = Some(codevalanche_agent_process::turn_processes::TurnBegan::at(start));
                    // The request's own moment, without the F3 margin (RV2 K1).
                    late_start = codevalanche_agent_process::turn_processes::LateStart::new(codevalanche_agent_process::turn_processes::clock());
                }
                let id = session.send_request(method, params).map_err(|e| e.code)?;
                if *method == "turn/start" {
                    resources.sink.turn_input_written();
                }
                if transferred.is_some() {
                    if let Some((_, reply)) = adoption.take() {
                        let _ = reply.try_send(ControlReply::Accepted);
                    }
                }
                drop(transferred);
                pending = Some((
                    id,
                    if *method == "turn/start" || *method == "thread/compact/start" {
                        None
                    } else {
                        Some(Instant::now() + startup_deadline())
                    },
                ));
            }
            failure_phase = FailurePhase::StartupResponse;
            if let Some((id, deadline)) = pending {
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    if stages[stage].0 == "config/read" {
                        stage += 1;
                        pending = None;
                        continue;
                    }
                    return Err("codex_startup_timeout".into());
                }
                if let Some(response) = session.take_response(id) {
                    let response = match response {
                        Ok(response) => response,
                        Err(error) if stages[stage].0 == "config/read" => {
                            let _ = error;
                            stage += 1;
                            pending = None;
                            continue;
                        }
                        Err(error)
                            if stages[stage].0 == "thread/fork"
                                && error.code == "request_failed" =>
                        {
                            let reason = if error.request_error_kind.as_deref()
                                == Some("thread_not_found")
                            {
                                "source_session_missing"
                            } else {
                                "fork_refused"
                            };
                            resources
                                .sink
                                .commit(json!({"kind":"native_fork_refused","reason":reason}))
                                .map_err(|e| e.code)?;
                            fork_refused = Some(reason);
                            let mut params = thread_params.clone();
                            params.as_object_mut().unwrap().remove("threadId");
                            params.as_object_mut().unwrap().remove("lastTurnId");
                            params.as_object_mut().unwrap().remove("excludeTurns");
                            params["ephemeral"] = json!(false);
                            if !config.startup.fork_fallback_tools.is_empty() {
                                params["dynamicTools"] = json!(config.startup.fork_fallback_tools);
                            }
                            stages[stage] = ("thread/start", params);
                            pending = None;
                            continue;
                        }
                        Err(error)
                            if stages[stage].0 == "thread/resume"
                                && error.code == "request_failed"
                                && error.request_error_kind.as_deref()
                                    == Some("thread_not_found") =>
                        {
                            let Some(fresh) = fresh_on_missing.take() else {
                                return Err("codex_cli_thread_not_found".into());
                            };
                            // `thread.resume_missing_fresh_start`
                            crate::runtime::run_trace::trace(
                                &fresh.run_id,
                                "thread.resume_missing_fresh_start",
                                json!({"protocolErrorCode": error.protocol_error_code}),
                            );
                            let mut files = fresh.attachments;
                            if let Some(materials) = fresh.materials {
                                files.extend(materials(resources.model.as_ref()));
                            }
                            if files.iter().any(|f| !f.absolute_path.is_absolute()) {
                                return Err("native_attachment_path_invalid".into());
                            }
                            stages[stage] = ("thread/start", fresh.params);
                            stages[stage + 1].1["input"] =
                                crate::runtime::native_plans::codex_input(
                                    &fresh.prompt,
                                    None,
                                    &files,
                                );
                            pending = None;
                            continue;
                        }
                        Err(error) => {
                            startup_failure_evidence(resources, &error);
                            return Err(error.code);
                        }
                    };
                    match stages[stage].0 {
                        "initialize" => {
                            if !response["userAgent"].is_string() {
                                return Err("codex_cli_initialize_contract_invalid".into());
                            }
                            session.notify("initialized").map_err(|e| e.code)?
                        }
                        "account/login/start" => {
                            if response["type"] != "apiKey" {
                                return Err("codex_cli_api_key_auth_failed".into());
                            }
                        }
                        "account/read" if api_login => {
                            if response["account"]["type"] != "apiKey" {
                                return Err("codex_cli_api_key_auth_failed".into());
                            }
                        }
                        "config/read" => {
                            personal_config = response["config"].clone();
                            for (method, params) in stages.iter_mut().skip(stage + 1) {
                                if matches!(*method, "thread/start" | "thread/resume" | "thread/fork") {
                                    keep_personal_developer_instructions(params, &personal_config);
                                }
                            }
                        }
                        "permissionProfile/list" => {
                            permission_pages += 1;
                            if let Some(cursor) = catalog_cursor(&response, permission.as_deref(), permission_pages)? {
                                stages[stage].1["cursor"] = json!(cursor);
                                pending = None;
                                continue;
                            }
                        }
                        "thread/start" | "thread/resume" | "thread/fork" => {
                            thread = response["thread"]["id"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .ok_or("codex_thread_identity_missing")?
                                .into();
                            if stages[stage].0 == "thread/resume"
                                && requested_thread.as_deref() != Some(thread.as_str())
                            {
                                return Err("codex_cli_thread_resume_identity_mismatch".into());
                            }
                            if stages[stage].0 == "thread/fork"
                                && requested_thread.as_deref() == Some(thread.as_str())
                            {
                                return Err("codex_cli_thread_fork_identity_mismatch".into());
                            }
                            if let Some(expected) = &permission {
                                if response["activePermissionProfile"]["id"] != *expected {
                                    return Err(
                                        "codex_cli_active_permission_profile_mismatch".into()
                                    );
                                }
                            }
                            if stages[stage].0 != "thread/start"
                                && thread_params.get("approvalPolicy").is_none()
                            {
                                let restated = restated_approval(&response, &personal_config);
                                for (key, value) in restated.as_object().unwrap() {
                                    stages[stage + 1].1[key] = value.clone();
                                }
                            }
                            projector.set_thread_id(&thread);
                            if let Some(report) = observed_permission_report(&response) {
                                resources
                                    .sink
                                    .commit(json!({"kind":"stdout","text":format!("{report}\n")}))
                                    .map_err(|error| error.code)?;
                            }
                            resources
                                .sink
                                .fork_point(fork_refused)
                                .map_err(|e| e.code)?;
                            inbox.set_identity(NativeIdentity::Codex {
                                thread_id: thread.clone(),
                                turn_id: turn.clone(),
                            });
                        }
                        "turn/start" => {
                            let continued = continuation_stage == Some(stage);
                            turn = response["turn"]["id"]
                                .as_str()
                                .filter(|s| {
                                    !s.is_empty()
                                        && !(continued
                                            && codevalanche_ai_connections::trim_ecma(s).is_empty())
                                })
                                .ok_or(if continued {
                                    "codex_cli_continuation_turn_absent"
                                } else {
                                    "codex_turn_identity_missing"
                                })?
                                .into();
                            if continued {
                                resources.model.trace(
                                    "local_continuation.started",
                                    json!({"evidence": "unfinished_native_plan"}),
                                );
                            } else {
                                resources.sink.turn_input_accepted(&[&thread, &turn]).map_err(|e| e.code)?;
                            }
                            inbox.set_identity(NativeIdentity::Codex {
                                thread_id: thread.clone(),
                                turn_id: turn.clone(),
                            });
                        }
                        _ => {}
                    }
                    stage += 1;
                    pending = None;
                }
            }
            failure_phase = FailurePhase::Turn;
            while let Ok(message) = inbox.commands.try_recv() {
                match message.command {
                    ControlCommand::Steer {
                        text,
                        expected_turn_id,
                        client_message_id,
                    } => {
                        if turn.is_empty()
                            || expected_turn_id != turn
                            || text.trim().is_empty()
                            || client_message_id.as_deref().is_none_or(|id| id.is_empty())
                        {
                            let _ = message.reply.try_send(ControlReply::Refused(
                                "run_not_live_or_identity_missing".into(),
                            ));
                            continue;
                        }
                        // `canDispatch` then `send`: a source that no longer takes new prompts refuses the steer.
                        let Ok(_sending) = resources.model.hold_prompt() else {
                            let _ = message
                                .reply
                                .try_send(ControlReply::Refused("run_not_live".into()));
                            continue;
                        };
                        failure_phase = FailurePhase::SendRequest;
                        let id=session.send_request("turn/steer",json!({"threadId":thread,"expectedTurnId":turn,"input":[{"type":"text","text":text,"text_elements":[]}],"clientUserMessageId":client_message_id})).map_err(|e|e.code)?;
                        steering_sent = true;
                        steering.insert(
                            id,
                            PendingSteer {
                                turn: turn.clone(),
                                client_message_id: client_message_id
                                    .expect("validated caller identity"),
                                deadline: Instant::now() + Duration::from_secs(5),
                                reply: Some(message.reply),
                            },
                        );
                    }
                    ControlCommand::Respond { id, result, error } => {
                        let key = id.to_string();
                        if !server_requests.contains_key(&key) {
                            let _ = message.reply.try_send(ControlReply::Refused(
                                "native_request_not_pending".into(),
                            ));
                            continue;
                        }
                        resources
                            .sink
                            .commit(
                                json!({"kind":"decision","id":id,"result":result,"error":error}),
                            )
                            .map_err(|e| e.code)?;
                        session.respond(id, result, error).map_err(|e| e.code)?;
                        server_requests.remove(&key);
                        let _ = message.reply.try_send(ControlReply::Accepted);
                    }
                    ControlCommand::Subagent {
                        stop,
                        child_id,
                        message: words,
                        message_id,
                    } => {
                        let lookup = |child: &str| {
                            projector
                                .subagent(child)
                                .map(|turn| turn.map(str::to_owned))
                        };
                        let request = super::subagent::request(
                            stop,
                            &child_id,
                            &words,
                            &message_id,
                            !turn.is_empty(),
                            &lookup,
                        );
                        match request.map(|(method, params)| session.send_request(method, params)) {
                            Ok(Ok(id)) => {
                                subagent_requests.insert(
                                    id,
                                    (Instant::now() + Duration::from_secs(8), message.reply),
                                );
                            }
                            Ok(Err(_)) => {
                                let _ = message
                                    .reply
                                    .try_send(ControlReply::Refused("turn_rejected".into()));
                            }
                            Err(code) => {
                                let _ = message.reply.try_send(ControlReply::Refused(code.into()));
                            }
                        }
                    }
                    _ => {
                        let _ = message.reply.try_send(ControlReply::NextTurn);
                    }
                }
            }
            let ids: Vec<_> = subagent_requests.keys().copied().collect();
            for id in ids {
                let verdict = match session.take_response(id) {
                    Some(Ok(_)) => ControlReply::Accepted,
                    Some(Err(_)) => ControlReply::Refused("turn_rejected".into()),
                    None if Instant::now() >= subagent_requests[&id].0 => {
                        ControlReply::Refused("turn_rejected".into())
                    }
                    None => continue,
                };
                if let Some((_, reply)) = subagent_requests.remove(&id) {
                    let _ = reply.try_send(verdict);
                }
            }
            let ids: Vec<_> = steering.keys().copied().collect();
            for id in ids {
                if let Some(response) = session.take_response(id) {
                    if let Some(mut pending) = steering.remove(&id) {
                        let verdict = match response {
                            Ok(result) if result["turnId"] == pending.turn => {
                                ControlReply::Accepted
                            }
                            Err(error) if error.code == "request_failed" => {
                                ControlReply::Refused("turn_rejected".into())
                            }
                            _ => ControlReply::Indeterminate,
                        };
                        if let Some(reply) = pending.reply.take() {
                            let _ = reply.try_send(verdict.clone());
                        }
                        let status = match &verdict {
                            ControlReply::Accepted => "accepted",
                            ControlReply::Refused(_) => "refused",
                            _ => "indeterminate",
                        };
                        // The native reply already answered the delivery. Keep
                        // its evidence in the ordered durable queue without
                        // holding every later input behind old streamed output.
                        // Result publication still waits for this queue to drain.
                        journal.queue(json!({"kind":"steer_ack","requestId":id,"clientMessageId":pending.client_message_id,"status":status,"accepted":verdict==ControlReply::Accepted,"turnId":pending.turn})).map_err(|e|e.code)?;
                    }
                } else if let Some(pending) = steering.get_mut(&id) {
                    if Instant::now() >= pending.deadline {
                        if let Some(reply) = pending.reply.take() {
                            let _ = reply.try_send(ControlReply::Indeterminate);
                        }
                    }
                }
            }
            failure_phase = FailurePhase::Event;
            let asked = codevalanche_agent_process::turn_processes::clock();
            match session.next_event(Some(Duration::from_millis(10))) {
                Ok(event) if event["kind"] == "notification" => {
                    let method = event["method"].as_str().unwrap_or("");
                    // L5h: events of a continued turn are no longer the run's.
                    if local.as_ref().is_some_and(|l| l.retired(&event["params"])) {
                        continue;
                    }
                    let params = &event["params"];
                    if method == "account/rateLimits/updated" {
                        quota_windows = Some(params.clone());
                    }
                    // A turn/start acknowledgment or user echo is not evidence
                    // the model acted. Other items can make redispatch unsafe.
                    if method.starts_with("item/") && params["item"]["type"] != "userMessage" {
                        model_work_observed = true;
                    }
                    let failed_terminal = method == "turn/failed"
                        || (method == "turn/completed" && params["turn"]["status"] == "failed");
                    if failed_terminal
                        && config.operation == CodexOperation::Turn
                        && !api_login
                        && !turn.is_empty()
                        && params["threadId"] == thread
                        && params["turn"]["id"] == turn
                        && crate::provider_routes::codex_frame::usage_limit_exceeded(&params["turn"])
                    {
                        quota_refused = true;
                        model_work_observed |= params["turn"]["items"]
                            .as_array()
                            .is_some_and(|items| items.iter().any(|item| item["type"] != "userMessage"));
                    }
                    if let Some(l) = local.as_mut() {
                        l.observe(method, params, &thread);
                    }
                    // L5f (`onTransportError`): the run's own native
                    // error goes to the reservation, which judges a
                    // managed engine's frame (death watch, slot refusal).
                    let error_thread = event["params"]["threadId"]
                        .as_str()
                        .filter(|t| !t.is_empty());
                    if method == "error"
                        && event["params"].is_object()
                        && (thread.is_empty() || error_thread.is_none_or(|t| t == thread))
                    {
                        resources
                            .model
                            .observe_transport_frame(&json!({"codexError": event["params"]}));
                        provider_rate_limited |= event["params"]["willRetry"] != true
                            && crate::provider_routes::codex_frame::rate_limited(&event["params"]);                        if event["params"]["willRetry"] != true {
                            provider_refusal = Some(event["params"].clone());
                        }
                        if let Some(l) = local.as_mut() {
                            l.error(&event["params"], &resources)?;
                        }
                    }
                    // N1-01 / #104 (Node `codexCliRunNotificationOwner`): the
                    // app-server settled a request itself; its card is
                    // withdrawn and nothing is answered for it any more.
                    if method == "serverRequest/resolved" {
                        let request_id = &event["params"]["requestId"];
                        if request_id.is_string() || request_id.is_number() {
                            if let Some(request) = server_requests.remove(&request_id.to_string()) {
                                resources
                                .sink
                                .commit(json!({"kind":"native_request_withdrawn","id":request["id"]}))
                                .map_err(|e| e.code)?;
                            }
                        }
                    }
                    if method == "mcpServer/startupStatus/updated" {
                        if let Some(name) = event["params"]["name"].as_str() {
                            if event["params"]["status"] == "starting" {
                                mcp_starting.insert(name.to_owned());
                                mcp_beside_tool |= turn_tool_started;
                            } else {
                                // A server is up (or failed); its "starting"
                                // may have come before this loop saw frames.
                                // Up only after a tool of the turn started:
                                // its process may look like the turn's.
                                mcp_starting.remove(name);
                                mcp_beside_tool |= turn_tool_started && turn_began.is_some();
                            }
                            if event["params"]["status"] != "starting"
                                && mcp_starting.is_empty()
                                && !turn_tool_started
                                && turn_began.is_some()
                            {
                                // The server's process was created just before it
                                // reported ready, and the turn's next process
                                // starts only after a tool call the model asks
                                // for, far later: read on time, ready is the
                                // exact start. Read late, a process created
                                // between the last empty queue and this read
                                // cannot be placed (S24-S4-01).
                                *turn_began = Some(late_start.read_at(codevalanche_agent_process::turn_processes::clock()));
                            }
                        }
                    }
                    if method == "item/started"
                        && !matches!(
                            event["params"]["item"]["type"].as_str(),
                            Some("agentMessage" | "reasoning" | "userMessage" | "plan" | "contextCompaction")
                        )
                    {
                        turn_tool_started = true;
                        mcp_beside_tool |= !mcp_starting.is_empty();
                    }
                    if method == "mcpServer/startupStatus/updated" {
                        let problem = crate::runtime::plugin_launch::codex_startup_problem(
                            &event["params"],
                            &plugin_names,
                        );
                        match &problem {
                            Some(problem) => {
                                codevalanche_ai_connections::plugin_mcp_health::note_startup(
                                    "codex", &problem.name,
                                    Some(problem.problem),
                                )
                            }
                            None => {
                                if let Some(name) = event["params"]["name"].as_str().filter(|n| {
                                    event["params"]["status"] == "ready"
                                        && plugin_names.iter().any(|m| m == n)
                                }) {
                                    codevalanche_ai_connections::plugin_mcp_health::note_startup(
                                        "codex", name, None,
                                    );
                                }
                            }
                        }
                        if let Some(problem) = problem {
                            if plugin_reported.insert(problem.name.clone()) {
                                if let Some(sentence) =
                                    crate::runtime::plugin_launch::describe_startup_problems(&[
                                        problem,
                                    ])
                                {
                                    resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"summary","content":sentence}})).map_err(|e| e.code)?;
                                }
                            }
                        }
                    }
                    if method == "item/completed" {
                        if let Some(material) = &resources.accepted_material {
                            material
                                .codex_echo(&event["params"], &thread, &turn)
                                .map_err(|e| e.code)?;
                        }
                    }
                    if method == "turn/started"
                        && event["params"]["threadId"] == thread
                        && turn.is_empty()
                    {
                        if let Some(id) = event["params"]["turn"]["id"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                        {
                            turn = id.into();
                            inbox.set_identity(NativeIdentity::Codex {
                                thread_id: thread.clone(),
                                turn_id: turn.clone(),
                            });
                        }
                    }
                    if method == "turn/failed"
                        && event["params"]["threadId"] == thread
                        && event["params"]["turn"]["id"] == turn
                    {
                        if let Some(l) = local.as_mut() {
                            l.failed_turn(&event["params"]["turn"], &resources)?;
                        }
                        resources.model.settle_transport_verdict();
                        if local.is_some() {
                            codex_local::classify(
                                &resources,
                                &mut projector,
                                &event["params"]["turn"],
                            );
                        }
                        resources.assert_current().map_err(|e| e.code)?;
                        return Err(file_turn_failure(&resources, provider_rate_limited, provider_refusal.as_ref(), &event["params"]["turn"], &safe_known));
                    }

                    if config.operation == CodexOperation::Compact
                        && event["params"]["threadId"] == thread
                    {
                        let params = &event["params"];
                        let event_turn = params["turnId"]
                            .as_str()
                            .or_else(|| params["turn"]["id"].as_str());
                        if method == "turn/started" && turn.is_empty() {
                            if let Some(id) = event_turn {
                                turn = id.into();
                                inbox.set_identity(NativeIdentity::Codex {
                                    thread_id: thread.clone(),
                                    turn_id: turn.clone(),
                                });
                            }
                        }
                        if event_turn == Some(turn.as_str()) && !turn.is_empty() {
                            if method == "item/started"
                                && params["item"]["type"] == "contextCompaction"
                                && compact_item.is_none()
                            {
                                compact_item = params["item"]["id"].as_str().map(str::to_owned);
                            }
                            if method == "item/completed"
                                && params["item"]["type"] == "contextCompaction"
                                && params["item"]["id"].as_str() == compact_item.as_deref()
                            {
                                compact_item_completed = compact_item.is_some();
                            }
                            // The incumbent observer rejects at once on its
                            // matching non-retrying native error, before or
                            // after the RPC ACK; a later terminal cannot win.
                            if method == "error" && params["willRetry"] != true {
                                use codevalanche_agent_process::redaction::{diagnostic, owner};
                                let message = params["error"]["message"]
                                    .as_str()
                                    .unwrap_or("codex_cli_compaction_failed");
                                return Err(owner(
                                    &diagnostic(&owner(message, &safe_known)),
                                    &safe_known,
                                ));
                            }
                            if method == "turn/completed" && !compact_item_completed {
                                return Err("codex_cli_compaction_completion_missing".into());
                            }
                        }
                    }
                    if method == "turn/completed"
                        && event["params"]["threadId"] == thread
                        && event["params"]["turn"]["id"] == turn
                    {
                        if event["params"]["turn"]["status"] != "completed" {
                            if let Some(l) = local.as_mut() {
                                l.failed_turn(&event["params"]["turn"], &resources)?;
                            }
                            // A crashed engine reads as the crash (W4-F1).
                            resources.model.settle_transport_verdict();
                            if local.is_some() {
                                codex_local::classify(
                                    &resources,
                                    &mut projector,
                                    &event["params"]["turn"],
                                );
                            }
                            resources.assert_current().map_err(|e| e.code)?;
                            return Err(file_turn_failure(&resources, provider_rate_limited, provider_refusal.as_ref(), &event["params"]["turn"], &safe_known));
                        }
                        // L5h (`continueLocalTurn`): a local turn that ended with its
                        // native plan unfinished is asked to carry on.
                        let mut continuing = false;
                        if let Some(l) = local.as_mut() {
                            let blocked = inbox.stop_requested()
                                || inbox.retire_requested()
                                || !server_requests.is_empty();
                            match l.continue_turn(&event["params"]["turn"], &turn, blocked) {
                                Continue::Start => {
                                    resources
                                        .model
                                        .assert_instance_current()
                                        .map_err(|e| e.code)?;
                                    let mut next = turn_template.clone();
                                    next["input"] = json!([{"type":"text","text":CONTINUATION_INPUT,"text_elements":[]}]);
                                    stages.push(("turn/start", next));
                                    continuation_stage = Some(stages.len() - 1);
                                    continuing = true;
                                }
                                Continue::Stalled => {
                                    return Err("codex_cli_local_plan_stalled".into())
                                }
                                Continue::No => {}
                            }
                        }
                        if !continuing {
                            inbox.close_steer_input();
                            terminal = true;
                            inbox.completed_answer.store(
                                event["params"]["turn"]["status"] == "completed",
                                Ordering::Release,
                            );
                        }
                    }
                    projector.push(
                        method,
                        event["params"].clone(),
                        started.elapsed().as_millis() as u64,
                    );
                }
                Ok(event) if event["kind"] == "server_request" => {
                    model_work_observed = true;
                    resources.sink.commit(event.clone()).map_err(|e| e.code)?;
                    server_requests.insert(event["id"].to_string(), event);
                }
                Ok(event) => resources.sink.commit(event).map_err(|e| e.code)?,
                Err(error) if error.code == "timeout" => late_start.queue_was_empty_at(asked),
                Err(error) => return Err(error.code),
            }
            projector.advance(started.elapsed().as_millis() as u64);
            for event in projector.take_events() {
                journal.queue(event).map_err(|e| e.code)?;
            }
            for mut control in projector.take_controls() {
                // Controls carry raw native params; acquired secrets never cross.
                scrub_known(&mut control, &safe_known);
                if let Some(l) = local.as_mut() {
                    l.control(&control);
                }
                if control["kind"] == "token_usage" {
                    codex_local::token_usage(&control["value"], &resources)?;
                }
                journal
                    .queue(json!({"kind":"projector_control","control":control}))
                    .map_err(|e| e.code)?;
            }
            if let Some(l) = local.as_mut() {
                l.tick(&resources)?;
            }
            if terminal && !attachment_outcome_emitted {
                if let Some(material) = &resources.accepted_material {
                    material
                        .codex_completed(resources.sink.as_ref(), &turn)
                        .map_err(|e| e.code)?;
                }
                attachment_outcome_emitted = true;
            }
            if terminal && stage == stages.len() && pending.is_none() {
                break;
            }
        }
        Ok(())
    })();
    inbox.close_steer_input();
    drop(local);
    // The turn's start, for the count of what it left running (S4.4).
    // RV1 F2: a server still starting when no tool ran is the CLI's: the turn
    // started nothing, so its start moves to now. Beside a tool: unknown.
    if mcp_beside_tool || (!mcp_starting.is_empty() && turn_tool_started) {
        *turn_began = None;
    } else if !mcp_starting.is_empty() && turn_began.is_some() {
        // Exact clock, as above: the starting server's process must not fall
        // inside the F3 margin.
        // S24-S4-01: a tool's process may already run behind messages not read.
        *turn_began = Some(late_start.read_at(codevalanche_agent_process::turn_processes::clock()));
    }
    // n10 NATIV: a turn-scoped Stop is the CLI's interrupt alone; the CLI is
    // kept and nothing the agent started is ended.
    let stopped_clean = inbox.turn_scoped() && stop_seen.is_some() && run_result.is_ok() && inbox.stop_requested() && !inbox.retire_requested();
    let retain = run_result.is_ok()
        && (stopped_clean
            || inbox.completed_answer.load(Ordering::Acquire)
                && resources.sink.retain_idle_process()
                && !inbox.stop_requested()
                && !inbox.retire_requested());
    if let Err(code) = &run_result {
        // Persist the primary stage before disposal can fail independently.
        failure_diagnostic(resources, failure_phase, false, code);
    }
    // One-shot consumers still project the real post-stop drain tail.
    if !retain {
        if let Err(error) = session.dispose() {
            failure_diagnostic(resources, FailurePhase::Dispose, true, &error.code);
            if run_result.is_ok() { run_result = Err(error.code); }
        }
    }
    interrupts.observe(session);
    for event in session.drain_events() {
        if event["kind"] == "server_request" {
            model_work_observed = true;
        }
        if event["kind"] == "notification" {
            let method = event["method"].as_str().unwrap_or("");
            if method.starts_with("item/") && event["params"]["item"]["type"] != "userMessage" {
                model_work_observed = true;
            }
            projector.push(
                method,
                event["params"].clone(),
                started.elapsed().as_millis() as u64,
            );
        } else {
            resources.sink.commit(event).map_err(|e| e.code)?;
        }
    }
    projector.finish();
    for event in projector.take_events() {
        resources.sink.commit(event).map_err(|e| e.code)?;
    }
    for (_, pending) in steering {
        if let Some(reply) = pending.reply {
            let _ = reply.try_send(ControlReply::Indeterminate);
        }
    }
    let snapshot = projector.snapshot();
    if quota_refused {
        resources
            .sink
            .codex_quota_observation(crate::runtime::quota_cli::CodexQuotaObservation {
                rate_limits: quota_windows.unwrap_or(Value::Null),
                thread_id: thread.clone(),
                model_work_observed,
                steering_sent,
            })
            .map_err(|e| e.code)?;
    }
    resources
        .sink
        .result(ActorResult {
            identity: inbox.identity(),
            answer: snapshot["safe"].as_str().unwrap_or("").into(),
            outcome: outcome(
                &run_result,
                inbox.stop_requested() || inbox.retire_requested(),
            ),
            usage: snapshot["state"]
                .get("usage")
                .filter(|v| !v.is_null())
                .cloned(),
            context: snapshot["state"]
                .get("contextWindow")
                .filter(|v| !v.is_null())
                .cloned(),
        })
        .map_err(|e| e.code)?;
    Ok(TurnEnd {
        result: run_result,
        thread,
        retain,
        stopped_clean,
        answer: snapshot["safe"].clone(),
        plugin,
    })
}

/// Replaces acquired known secrets inside every decoded string value.
fn scrub_known(value: &mut Value, known: &[String]) {
    match value {
        Value::String(text) => {
            for secret in known.iter().filter(|s| !s.is_empty()) {
                if text.contains(secret.as_str()) {
                    *text = text.replace(secret.as_str(), "[REDACTED]");
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| scrub_known(v, known)),
        Value::Object(map) => map.values_mut().for_each(|v| scrub_known(v, known)),
        _ => {}
    }
}
/// A thread's `developerInstructions` replace the person's own
/// `developer_instructions` from their Codex config; when the app sets some
/// (the Missions coordinator's playbook), the person's come first, as the
/// incumbent `codexCliRunThread.ts` joined them.
fn keep_personal_developer_instructions(params: &mut Value, personal_config: &Value) {
    let personal = personal_config["developer_instructions"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let ours = params["developerInstructions"].as_str().map(str::trim).filter(|s| !s.is_empty());
    if let (Some(personal), Some(ours)) = (personal, ours) {
        if !ours.starts_with(personal) {
            params["developerInstructions"] = Value::String(format!("{personal}\n\n{ours}"));
        }
    }
}

#[cfg(test)]
mod developer_instructions_tests {
    use super::keep_personal_developer_instructions;
    use serde_json::json;

    #[test]
    fn the_persons_own_developer_instructions_come_before_the_apps() {
        let mut params = json!({"developerInstructions": "Coordinator playbook"});
        keep_personal_developer_instructions(&mut params, &json!({"developer_instructions": "Answer in Romanian."}));
        assert_eq!(params["developerInstructions"], "Answer in Romanian.\n\nCoordinator playbook");
        // A second pass (a retried stage) does not repeat them.
        keep_personal_developer_instructions(&mut params, &json!({"developer_instructions": "Answer in Romanian."}));
        assert_eq!(params["developerInstructions"], "Answer in Romanian.\n\nCoordinator playbook");
        // Nothing of the app's: the thread keeps the person's config as it is.
        let mut plain = json!({"cwd": "/w"});
        keep_personal_developer_instructions(&mut plain, &json!({"developer_instructions": "Answer in Romanian."}));
        assert!(plain.get("developerInstructions").is_none());
    }
}

#[cfg(test)]
mod contract_tests;

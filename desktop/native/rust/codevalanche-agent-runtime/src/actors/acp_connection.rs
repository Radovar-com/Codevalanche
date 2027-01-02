//! L5d: a run over an ACP connection (`acpExternalAgentProvider.ts` plus
//! `codevalancheAcpClient.ts`): the client sequence Node runs against the
//! person's own agent, with Node's error codes.
//!
//! initialize (with `clientInfo`) -> authentication re-check -> the grok
//! own-key `authenticate` -> `session/load` of the conversation's record when
//! the agent advertises `loadSession`, else `session/new` -> model, level and mode
//! selection (config selector first, the legacy methods otherwise) -> the
//! connection's revision check -> `session/prompt`.
use super::{controls::*, *};
use crate::acp_connections::{admission::Admitted, policy, session, store};
use codevalanche_acp_client::{AcpClient, AcpEvent};
use codevalanche_agent_process::{redaction::AnswerStream, AgentProcess, ProcessEvent};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

pub struct AcpConnectionRun {
    pub project_full_access: bool,
    pub helper: PathBuf,
    pub admitted: Admitted,
    /// The prompt as the run delivers it (handoff context included when the
    /// conversation starts a fresh agent session).
    pub prompt: String,
    pub run_id: String,
    /// `clientInfo.version` (the app's version).
    pub client_version: String,
    /// The session the plan found stored for this conversation.
    pub resume: Option<String>,
    /// f96: the app's own tools (files, preview, browser, conversations and the
    /// rest the person allows), offered to the agent as one stdio MCP server in
    /// `session/new` and `session/load`, as Claude Code and ZCode get them.
    pub mcp: Option<super::mcp::McpOwner>,
    /// f97: the person's own MCP servers (Settings > Plugins), as the plugin
    /// registry projects them for Claude Code: `{name: {command, args, env}}`
    /// or `{name: {type, url, headers}}`, in the registry's order.
    pub plugin_servers: Value,
}

/// f97: the person's own servers in ACP's `McpServer` shape, after the app's
/// tools. A stdio server always goes; an http or sse one only to an agent
/// that says it takes that transport (`mcpCapabilities`); a name the app's
/// tools already use, or a row of an unknown shape, is left out.
pub fn acp_plugin_servers(plugins: &Value, capabilities: &Value) -> Vec<Value> {
    let pairs = |value: &Value| -> Vec<Value> {
        value.as_object().into_iter().flatten().map(|(name, value)| json!({"name": name, "value": value})).collect()
    };
    plugins.as_object().into_iter().flatten().filter(|(name, _)| name.as_str() != MCP_SERVER_NAME).filter_map(|(name, server)| {
        if let Some(command) = server["command"].as_str() {
            return Some(json!({"name": name, "command": command, "args": server["args"].as_array().cloned().unwrap_or_default(), "env": pairs(&server["env"])}));
        }
        let url = server["url"].as_str()?;
        let kind = match server["type"].as_str() {
            Some("sse") => "sse",
            _ => "http",
        };
        (capabilities["mcpCapabilities"][kind] == true).then(|| json!({"type": kind, "name": name, "url": url, "headers": pairs(&server["headers"])}))
    }).collect()
}

/// f96: ACP's stdio `McpServer` for the app's tools server: `name`, `command`,
/// `args` and `env` as name/value pairs. No server, no entry.
pub fn acp_mcp_servers(server: Option<&Value>) -> Value {
    let Some(server) = server else { return json!([]) };
    let env: Vec<Value> = server["env"].as_object().into_iter().flatten().map(|(name, value)| json!({"name": name, "value": value})).collect();
    json!([{"name": MCP_SERVER_NAME, "command": server["command"], "args": server["args"].as_array().cloned().unwrap_or_default(), "env": env}])
}
/// The name the agent shows the app's tools under (the ZCode actor's, too).
pub const MCP_SERVER_NAME: &str = "codevalanche_peer";
/// The admitted id of Google's Antigravity CLI (`agy`).
pub use codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_AGENT_ID;

/// 23 Nov 2026 (Google's terms for Gemini subscriptions): while
/// `ANTIGRAVITY_CONSUMER_TOS_STRICT` is on, Antigravity runs as the person's
/// own unmodified `agy` with only the person's own prompts. It is offered no
/// tools from this app and none of the person's plugin servers; `agy` keeps
/// its own MCP configuration.
pub fn offers_tools(agent_id: &str) -> bool {
    !codevalanche_ai_connections::antigravity_policy::antigravity_restricted(agent_id)
}

impl AcpConnectionRun {
    /// B2-stop4: what must match for a later turn of the conversation to go
    /// into the held agent (the same connection revision and launch).
    pub fn reuse_key(&self) -> Vec<String> {
        let a = &self.admitted;
        let mut key = vec!["acp-connection".into(), self.helper.display().to_string(), a.connection_id.clone(), a.agent_id.clone(),
            a.revision.to_string(), a.command.display().to_string(), a.cwd.display().to_string(), format!("{:?}", a.model_id),
            format!("{:?}", a.effort), format!("{:?}", a.mode_id), format!("{:?}", a.authenticated_method_id), a.grok_own_key.to_string(), a.cursor.to_string()];
        key.push(self.project_full_access.to_string());
        key.extend(a.args.iter().cloned());
        // f97: which of the person's servers the session was opened with.
        key.push(format!("plugins:{}", self.plugin_servers.as_object().map(|m| m.keys().cloned().collect::<Vec<_>>().join("\u{1f}")).unwrap_or_default()));
        key
    }
    pub fn resumed_session(&self) -> Option<&str> {
        self.resume.as_deref()
    }
}

const REQUEST: Duration = Duration::from_secs(30);
const AUTHENTICATION: Duration = Duration::from_secs(180);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    Initialize,
    Authenticate,
    OpenSession,
    SelectModel,
    SelectLevel,
    SelectMode,
    Prompt,
}

fn is_record(value: &Value) -> bool {
    value.is_object()
}
fn records(value: &Value) -> Vec<&Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| is_record(v))
        .collect()
}
/// Prefer the typed selector, as select() does. Never send an invented
/// mode to a connection without an explicit full-access option.
fn project_mode(session: &Value) -> Option<String> {
    let offered = if let Some(selector) = records(&session["configOptions"]).into_iter().find(|o| o["category"] == "mode") {
        if selector["type"] != "select" || !selector["id"].is_string() {
            return None;
        }
        flat_options(selector).into_iter().filter_map(|o| o["value"].as_str()).collect::<Vec<_>>()
    } else {
        records(&session["modes"]["availableModes"]).into_iter().filter_map(|o| o["id"].as_str()).collect()
    };
    ["full", "full-access", "danger-full-access", "bypassPermissions", "yolo"]
        .into_iter().find(|id| offered.contains(id)).map(str::to_owned)
}

/// Node's `{ group, options }` flattening of a selector's options.
fn flat_options(selector: &Value) -> Vec<&Value> {
    records(&selector["options"])
        .into_iter()
        .flat_map(|option| {
            if option["group"].is_string() {
                records(&option["options"])
            } else {
                vec![option]
            }
        })
        .collect()
}

struct Machine<'a> {
    run: &'a AcpConnectionRun,
    client: AcpClient,
    phase: Phase,
    session_id: Option<String>,
    session: Value,
    capabilities: Value,
    reported: Vec<policy::AuthMethod>,
    allowed_auth: Vec<String>,
    /// The selection whose confirmation is awaited: (`configId`, wanted value).
    confirming: Option<(String, String)>,
    /// The stored session a `session/load` in flight resumes.
    loading: Option<String>,
    answer: String,
    /// The same answer as it is shown, chunk by chunk, with no key in it.
    shown: AnswerStream,
    prompt_active: bool,
    /// B2-stop4: a later run's prompt and run id in the held session.
    turn: Option<(String, String)>,
}

type Frame = Value;

impl<'a> Machine<'a> {
    fn new(run: &'a AcpConnectionRun) -> Self {
        Self {
            run,
            client: AcpClient::new(),
            phase: Phase::Initialize,
            session_id: None,
            session: json!({}),
            capabilities: json!({}),
            reported: vec![],
            allowed_auth: if run.admitted.grok_own_key {
                vec!["xai.api_key".into()]
            } else if run.admitted.agent_id == ANTIGRAVITY_AGENT_ID {
                vec![policy::ANTIGRAVITY_SIGN_IN.into()]
            } else {
                vec![]
            },
            confirming: None,
            loading: None,
            answer: String::new(),
            shown: AnswerStream::default(),
            prompt_active: false,
            turn: None,
        }
    }
    fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Frame, String> {
        match timeout {
            Some(limit) => self.client.request_with_timeout(method, params, limit),
            None => self.client.request(method, params),
        }
        .map_err(|e| e.code)
    }
    fn first(&mut self) -> Result<Frame, String> {
        self.request(
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"codevalanche","version":self.run.client_version}}),
            Some(REQUEST),
        )
    }
    fn credential_provider(&self) -> Option<&str> {
        self.run.admitted.credential_provider_id.as_deref()
    }
    fn session_id(&self) -> Result<&str, String> {
        self.session_id
            .as_deref()
            .ok_or_else(|| "acp_session_missing".into())
    }
    /// The response to the request this phase sent. Returns the next frame, or
    /// `None` when the turn is complete.
    fn on_response(&mut self, method: &str, result: Value) -> Result<Option<Frame>, String> {
        if !codevalanche_acp_client::validate_result(method, &result) {
            return Err("acp_invalid_result".into());
        }
        match (self.phase, method) {
            (Phase::Initialize, "initialize") => {
                if result["protocolVersion"].as_f64() != Some(1.0) {
                    return Err("acp_protocol_version_unsupported".into());
                }
                let methods: Vec<Value> = records(&result["authMethods"])
                    .into_iter()
                    .cloned()
                    .collect();
                // The observation Node's private setup callback takes: id as a string, type only when present.
                self.reported = methods
                    .iter()
                    .map(|m| policy::AuthMethod {
                        id: m["id"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| m["id"].to_string()),
                        kind: m.get("type").map(|t| t.as_str().map(str::to_owned)),
                    })
                    .collect();
                self.capabilities = if result["agentCapabilities"].is_object() {
                    result["agentCapabilities"].clone()
                } else {
                    json!({})
                };
                // Only the shipped-implemented methods survive (`allowedAuthMethodIds`).
                let initialized_methods: Vec<String> = methods
                    .iter()
                    .filter(|m| {
                        m["id"]
                            .as_str()
                            .is_some_and(|id| self.allowed_auth.iter().any(|a| a == id))
                            && (m.get("type").is_none() || m["type"] == "agent")
                    })
                    .filter_map(|m| m["id"].as_str().map(str::to_owned))
                    .collect();
                if !policy::authentication_permitted(
                    &self.run.admitted.agent_id,
                    &self.reported,
                    self.run.admitted.authenticated_method_id.as_deref(),
                    self.credential_provider(),
                ) {
                    return Err("acp_authentication_required".into());
                }
                if self.run.admitted.grok_own_key {
                    if !policy::authentication_permitted(
                        &self.run.admitted.agent_id,
                        &self.reported,
                        Some("xai.api_key"),
                        Some("grok"),
                    ) {
                        return Err("acp_authentication_required".into());
                    }
                    if !initialized_methods.iter().any(|m| m == "xai.api_key") {
                        return Err("acp_auth_method_forbidden".into());
                    }
                    self.phase = Phase::Authenticate;
                    return self
                        .request(
                            "authenticate",
                            json!({"methodId":"xai.api_key","_meta":{"headless":true}}),
                            Some(AUTHENTICATION),
                        )
                        .map(Some);
                }
                // `agy acp` opens no session before `authenticate` (so it authenticates eagerly);
                // the Google account signed in on this PC answers without a browser.
                if self.run.admitted.agent_id == ANTIGRAVITY_AGENT_ID {
                    if !initialized_methods.iter().any(|m| m == policy::ANTIGRAVITY_SIGN_IN) {
                        return Err("acp_authentication_required".into());
                    }
                    self.phase = Phase::Authenticate;
                    return self
                        .request(
                            "authenticate",
                            json!({"methodId":policy::ANTIGRAVITY_SIGN_IN}),
                            Some(AUTHENTICATION),
                        )
                        .map(Some);
                }
                self.open_session().map(Some)
            }
            (Phase::Authenticate, "authenticate") => self.open_session().map(Some),
            (Phase::OpenSession, "session/new" | "session/load") => {
                let id = if method == "session/load" {
                    self.loading.take().ok_or("acp_provider_unavailable")?
                } else {
                    result["sessionId"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| result["sessionId"].to_string())
                };
                self.session = result;
                self.session_id = Some(id);
                self.phase = Phase::SelectModel;
                self.select("model")
            }
            (Phase::SelectModel | Phase::SelectLevel | Phase::SelectMode, "session/set_config_option") => {
                let (config_id, wanted) =
                    self.confirming.take().ok_or("acp_selection_unconfirmed")?;
                let confirmed = records(&result["configOptions"])
                    .into_iter()
                    .find(|o| o["id"] == config_id)
                    .cloned();
                match confirmed {
                    Some(option)
                        if option["type"] == "select" && option["currentValue"] == wanted => {}
                    _ => return Err("acp_selection_unconfirmed".into()),
                }
                self.session["configOptions"] = result["configOptions"].clone();
                self.next_selection()
            }
            (Phase::SelectModel | Phase::SelectMode, "session/set_model" | "session/set_mode") => {
                self.next_selection()
            }
            (Phase::Prompt, "session/prompt") => {
                self.prompt_active = false;
                match result["stopReason"].as_str() {
                    Some("end_turn") => Ok(None),
                    Some("cancelled") => Err("acp_cancelled".into()),
                    Some("refusal") => Err("acp_turn_declined".into()),
                    Some("max_turn_requests") => Err("acp_turn_step_cap".into()),
                    _ => Err("acp_turn_incomplete".into()),
                }
            }
            _ => Ok(None),
        }
    }
    /// f96 + f97: the app's tools, then the person's own servers. None to Antigravity.
    fn mcp_servers(&self) -> Value {
        if !offers_tools(&self.run.admitted.agent_id) {
            return json!([]);
        }
        let mut servers = acp_mcp_servers(self.run.mcp.as_ref().map(|o| o.server())).as_array().cloned().unwrap_or_default();
        servers.extend(acp_plugin_servers(&self.run.plugin_servers, &self.capabilities));
        Value::Array(servers)
    }
    fn open_session(&mut self) -> Result<Frame, String> {
        self.phase = Phase::OpenSession;
        let cwd = self.run.admitted.cwd.to_string_lossy().into_owned();
        // The conversation's record is consulted only when the agent can load.
        let loads = self.capabilities["loadSession"] == true;
        if loads {
            if let Some(scope) = &self.run.admitted.session {
                let prepared = scope
                    .prepare(&self.run.admitted.user_data)
                    .map_err(|_| "acp_provider_unavailable".to_owned())?;
                if let Some(id) = prepared.session_id {
                    self.loading = Some(id.clone());
                    return self.request(
                        "session/load",
                        json!({"cwd":cwd,"mcpServers":self.mcp_servers(),"sessionId":id}),
                        Some(REQUEST),
                    );
                }
            }
        } else if self.run.resume.is_some() {
            return Err("acp_resume_unsupported".into());
        }
        self.request(
            "session/new",
            json!({"cwd":cwd,"mcpServers":self.mcp_servers()}),
            Some(REQUEST),
        )
    }
    /// The next selection (model, reasoning level, then mode), or the prompt.
    fn next_selection(&mut self) -> Result<Option<Frame>, String> {
        if self.phase == Phase::SelectModel {
            self.phase = Phase::SelectLevel;
            return self.select("thought_level");
        }
        if self.phase == Phase::SelectLevel {
            self.phase = Phase::SelectMode;
            return self.select("mode");
        }
        self.phase = Phase::Prompt;
        self.prompt_frame().map(Some)
    }
    fn run_id(&self) -> &str {
        self.turn.as_ref().map_or(self.run.run_id.as_str(), |turn| turn.1.as_str())
    }
    fn prompt_frame(&mut self) -> Result<Frame, String> {
        let session = self.session_id()?.to_owned();
        self.prompt_active = true;
        self.request(
            "session/prompt",
            json!({"sessionId":session,"prompt":[{"type":"text","text":self.turn.as_ref().map_or(self.run.prompt.as_str(), |turn| turn.0.as_str())}]}),
            None,
        )
    }
    /// `setModel` / `setMode`: `None` leaves the agent's own choice.
    fn select(&mut self, category: &str) -> Result<Option<Frame>, String> {
        let wanted = if category == "model" {
            self.run.admitted.model_id.clone()
        } else if category == "thought_level" {
            self.run.admitted.effort.clone()
        } else if self.run.project_full_access {
            project_mode(&self.session)
        } else {
            self.run.admitted.mode_id.clone()
        };
        let Some(wanted) = wanted else {
            return self.next_selection();
        };
        let session = self.session_id()?.to_owned();
        let selector = records(&self.session["configOptions"])
            .into_iter()
            .find(|o| o["category"] == category)
            .cloned();
        let unavailable = match category {
            "model" => "acp_model_unavailable",
            "thought_level" => "acp_option_unavailable",
            _ => "acp_mode_unavailable",
        };
        if let Some(selector) = selector {
            let usable = selector["type"] == "select"
                && selector["id"].is_string()
                && flat_options(&selector).iter().any(|o| o["value"] == wanted);
            if !usable {
                return Err(unavailable.into());
            }
            let config_id = selector["id"].as_str().unwrap_or_default().to_owned();
            self.confirming = Some((config_id.clone(), wanted.clone()));
            return self
                .request(
                    "session/set_config_option",
                    json!({"sessionId":session,"configId":config_id,"value":wanted}),
                    Some(REQUEST),
                )
                .map(Some);
        }
        // Levels exist only as a selector.
        if category == "thought_level" {
            return Err(unavailable.into());
        }
        let (list, key, method, field) = if category == "model" {
            ("models", "availableModels", "session/set_model", "modelId")
        } else {
            ("modes", "availableModes", "session/set_mode", "id")
        };
        let offered = self.session[list].is_object()
            && records(&self.session[list][key])
                .iter()
                .any(|m| m[field] == wanted);
        if !offered {
            return Err(unavailable.into());
        }
        self.request(
            method,
            json!({"sessionId":session,field:wanted}),
            Some(REQUEST),
        )
        .map(Some)
    }
}
fn write(process: &mut AgentProcess, frame: &Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(frame).map_err(|_| "acp_invalid_request")?;
    bytes.push(b'\n');
    process
        .write(&bytes)
        .map_err(|_| "acp_process_closed".into())
}

fn show(resources: &ActorResources, run_id: &str, text: String) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    resources
        .sink
        .commit(json!({"kind":"stdout","text":format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","source":"acp","itemId":run_id,"text":text,"done":false}))}))
        .map_err(|e| e.code)
}

/// n10 NATIV / B2-stop4: writes the next turn's `session/prompt` into the held
/// session, under the adopting run's authority, model check and prompt fence,
/// as the agent takes the next message. Returns the adopting run's resources.
fn take_turn(process: &mut AgentProcess, machine: &mut Machine<'_>, mut turn: super::TurnHandoff, tools: &mut Vec<super::mcp::McpOwner>) -> Result<ActorResources, String> {
    if machine.session_id.is_none() || process.child_exit_code().is_some() {
        return Err("acp_held_session_gone".into());
    }
    if machine.prompt_active || machine.phase != Phase::Prompt {
        return Err("acp_turn_incomplete".into());
    }
    let (Some(prompt), Some(run_id)) = (turn.prompt["prompt"].as_str(), turn.prompt["runId"].as_str()) else {
        return Err("acp_handoff_invalid".into());
    };
    let (prompt, run_id) = (prompt.to_owned(), run_id.to_owned());
    // f96: the session's tools server stays the one it was opened with; while
    // the turn changes hands its calls wait, then answer for the adopting run.
    let next = turn.mcp.take();
    let first = machine.run.mcp.as_ref();
    for owner in first.into_iter().chain(tools.iter()).chain(next.as_ref()) {
        owner.hold();
    }
    let taken = (|| {
        turn.resources.assert_current().map_err(|e| e.code)?;
        let _guard = turn.authority.transfer().map_err(|e| e.code)?;
        turn.resources.model.assert_current().map_err(|e| e.code)?;
        let _sending = turn.resources.model.hold_prompt().map_err(|e| e.code)?;
        machine.turn = Some((prompt, run_id));
        machine.answer.clear();
        machine.shown = AnswerStream::default();
        let frame = machine.prompt_frame()?;
        write(process, &frame).map_err(|_| "acp_held_session_gone".to_owned())
    })();
    match (&taken, next) {
        (Ok(()), Some(next)) => tools.push(next),
        // A refused turn's own server is dropped, unrouted.
        (_, Some(next)) => next.route_to(None),
        (_, None) => {}
    }
    // The newest adopted server (or the session's own) answers every call.
    let target = tools.last().or(first);
    for owner in first.into_iter().chain(tools.iter()) {
        owner.route_to(target);
    }
    taken.map(|()| turn.resources)
}
pub fn spawn(resources: ActorResources, config: AcpConnectionRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut resources = resources;
        // B2-stop4: the runs that handed their turn on stay alive with the CLI.
        let mut handed_over: Vec<ActorResources> = Vec::new();
        // f96: the tools servers of the runs that adopted the held session.
        let mut adopted_tools: Vec<super::mcp::McpOwner> = Vec::new();
        let mut closure = true;
        let result = (|| -> Result<(), String> {
            resources.assert_current().map_err(|e| e.code)?;
            // n10 NATIV / B2-stop2: an ACP session's Stop is its own
            // `session/cancel`; the runner ends the Job only on close. A
            // session the app does not keep is closed by this actor after the
            // cancel, never by the runner at Stop, which raced the cancel.
            let owned = resources.sink.retain_idle_process();
            let cli = start::prepare(&resources, &inbox, start::CliStart { args: &[], overlay: None, helper: config.helper.clone(), stop: start::StopRule::OfTheCli })
                .map_err(|e| e.code)?;
            let mut process = cli.start(&resources, "acp", &mut closure).map_err(|e| start::failure(&e, "acp_process_failed"))?;
            let mut machine = Machine::new(&config);
            // (native request id) -> (id, params) of a question awaiting the person.
            let mut requests: BTreeMap<String, (Value, Value)> = BTreeMap::new();
            let mut calls = crate::runtime::reaction_requests::Calls::default();
            let mut direct_exit_observed: Option<Instant> = None;
            let mut started = false;
            let mut run_result;
            'turns: loop {
            run_result = (|| -> Result<(), String> {
                let mut checks = super::idle_check::IdleCheck::default();
                if !started {
                    started = true;
                    let frame = machine.first()?;
                    write(&mut process, &frame)?;
                }
                let mut finished = false;
                loop {
                    if inbox.stop_requested() || inbox.retire_requested() {
                        if let Some(id) = &machine.session_id {
                            let trace = inbox.stop_trace();
                            let frame = super::stop_id::acp_session_cancel(id, trace.as_ref());
                            let sent = write(&mut process, &frame);
                            if let Some(trace) = trace {
                                trace.written("acp_connection", "session/cancel", sent.is_ok());
                            }
                            // session/cancel is a notification. Only the correlated
                            // session/prompt response can settle an owned prompt.
                            let draining = owned && sent.is_ok() && machine.prompt_active
                                && !inbox.retire_requested();
                            // Give a retained turn the same bounded settlement window
                            // as Pi and Muse. Keep the one-shot shutdown grace intact.
                            let window = if draining { Duration::from_secs(5) } else { Duration::from_millis(300) };
                            let end = Instant::now() + window;
                            while Instant::now() < end {
                                if draining {
                                    if inbox.retire_requested() || process.child_exit_code().is_some() {
                                        break;
                                    }
                                    checks.open_turn(&resources)?;
                                }
                                match process.recv_timeout(Duration::from_millis(20)) {
                                    Ok(ProcessEvent::Stdout(bytes)) if draining => {
                                        let Ok(events) = machine.client.feed(&bytes) else { break };
                                        for event in events {
                                            let AcpEvent::Response { method, result, .. } = event else { continue };
                                            if method != "session/prompt" || machine.phase != Phase::Prompt
                                                || !matches!(result["stopReason"].as_str(), Some("cancelled" | "end_turn"))
                                            {
                                                continue;
                                            }
                                            checks.now(&resources)?;
                                            match machine.on_response(&method, result) {
                                                Ok(None) => {}
                                                Err(code) if code == "acp_cancelled" => {}
                                                _ => break,
                                            }
                                        }
                                        if !machine.prompt_active {
                                            break;
                                        }
                                    }
                                    Ok(ProcessEvent::Exit(_)) => break,
                                    _ => {}
                                }
                            }
                            if draining && !machine.prompt_active {
                                for (_, (id, _)) in std::mem::take(&mut requests) {
                                    resources.sink.commit(json!({"kind":"native_request_withdrawn","id":id}))
                                        .map_err(|e| e.code)?;
                                }
                            }
                        }
                        break;
                    }
                    checks.open_turn(&resources)?;
                    if process.child_exit_code().is_some() {
                        let observed = direct_exit_observed.get_or_insert_with(Instant::now);
                        if observed.elapsed() >= Duration::from_secs(2) { return Err("acp_process_closed".into()); }
                    }
                    while let Ok(message) = inbox.commands.try_recv() {
                        checks.command(&resources, &message)?;
                        match message.command {
                            ControlCommand::Respond { id, result, .. } => {
                                let key = id.to_string();
                                let Some((native_id, params)) = requests.get(&key) else {
                                    let _ = message.reply.try_send(ControlReply::Refused(
                                        "native_request_not_pending".into(),
                                    ));
                                    continue;
                                };
                                let wanted = match result["decision"].as_str() {
                                    Some("allow_session") if always_offer(params).is_some() => "allow_always",
                                    Some("allow_once" | "allow_session") => "allow_once",
                                    _ => "reject_once",
                                };
                                let frame = permission_response(native_id, params, Some(wanted));
                                resources
                                    .sink
                                    .commit(json!({"kind":"decision","id":id,"result":result}))
                                    .map_err(|e| e.code)?;
                                write(&mut process, &frame)?;
                                requests.remove(&key);
                                let _ = message.reply.try_send(ControlReply::Accepted);
                            }
                            _ => {
                                let _ = message.reply.try_send(ControlReply::NextTurn);
                            }
                        }
                    }
                    let mut events = machine.client.expire_timeouts(Instant::now());
                    match process.recv_timeout(Duration::from_millis(10)) {
                        // A signed-out `agy acp` prints a browser link instead of answering.
                        Ok(ProcessEvent::Stdout(bytes)) if machine.run.admitted.agent_id == ANTIGRAVITY_AGENT_ID
                            && bytes.windows(policy::ANTIGRAVITY_SIGN_IN_PREFIX.len()).any(|w| w == policy::ANTIGRAVITY_SIGN_IN_PREFIX.as_bytes()) =>
                        {
                            return Err("acp_authentication_required".into())
                        }
                        Ok(ProcessEvent::Stdout(bytes)) => events.extend(machine.client.feed(&bytes).map_err(|e| match e.code.as_str() {
                            "acp_frame_too_large" => "acp_frame_too_large".to_owned(),
                            _ => "acp_invalid_frame".to_owned(),
                        })?),
                        Ok(ProcessEvent::Stderr(bytes)) => resources
                            .sink
                            .commit(json!({"kind":"stderr","text":codevalanche_agent_process::redaction::diagnostic(&String::from_utf8_lossy(&bytes))}))
                            .map_err(|e| e.code)?,
                        Ok(ProcessEvent::Exit(_)) => return Err("acp_process_closed".into()),
                        Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                        Err(_) => return Err("acp_process_closed".into()),
                    }
                    for event in events {
                        if super::acp::takes_a_check(&event) {
                            checks.now(&resources)?;
                        }
                        match event {
                            AcpEvent::Response { id: rpc_id, method, result, .. } => {
                                let opened =
                                    matches!(method.as_str(), "session/new" | "session/load")
                                        && machine.phase == Phase::OpenSession;
                                let loaded = method == "session/load";
                                let was_prompt = machine.phase == Phase::Prompt && method == "session/prompt";
                                let next = machine.on_response(&method, result)?;
                                if was_prompt {
                                    resources.sink.turn_input_accepted(&[machine.session_id()?, &rpc_id.to_string()]).map_err(|e| e.code)?;
                                }
                                if opened {
                                    let id = machine.session_id()?.to_owned();
                                    if !loaded && machine.capabilities["loadSession"] == true {
                                        // The conversation's first native session is remembered at once.
                                        if let Some(scope) = &config.admitted.session {
                                            let prepared =
                                                scope.prepare(&config.admitted.user_data).map_err(
                                                    |_| "acp_provider_unavailable".to_owned(),
                                                )?;
                                            session::write_session(
                                                &prepared.home,
                                                &prepared.binding,
                                                &id,
                                            )
                                            .map_err(|_| "acp_provider_unavailable".to_owned())?;
                                        }
                                    }
                                    inbox.set_identity(NativeIdentity::Acp { session_id: id });
                                }
                                match next {
                                    Some(frame) => {
                                        if frame["method"] == "session/prompt" {
                                            // Before the prompt: the connection must be the revision admitted.
                                            let current = store::get(
                                                &config.admitted.user_data,
                                                &config.admitted.connection_id,
                                            )
                                            .map_err(|_| "acp_provider_unavailable".to_owned())?;
                                            if current.and_then(|c| c["revision"].as_u64())
                                                != Some(config.admitted.revision)
                                            {
                                                return Err("acp_configuration_changed".into());
                                            }
                                        }
                                        write(&mut process, &frame)?;
                                    }
                                    None => {
                                        let rest = machine.shown.flush();
                                        show(&resources, machine.run_id(), rest)?;
                                        resources
                                            .sink
                                            .commit(json!({"kind":"stdout","text":format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","source":"acp","itemId":machine.run_id(),"text":"","done":true}))}))
                                            .map_err(|e| e.code)?;
                                        inbox
                                            .completed_answer
                                            .store(true, std::sync::atomic::Ordering::Release);
                                        finished = true;
                                    }
                                }
                            }
                            AcpEvent::ErrorResponse { ref error, .. } => {
                                crate::runtime::agent_failure::tell(&*resources.sink, error);
                                return Err("acp_rpc_error".into());
                            }
                            AcpEvent::RequestFailed { error, .. } => return Err(error.code),
                            AcpEvent::SessionUpdate { params, .. } => {
                                if !codevalanche_acp_client::validate_update(&params)
                                    || machine.session_id.as_deref() != params["sessionId"].as_str()
                                {
                                    continue;
                                }
                                let update = &params["update"];
                                match update["sessionUpdate"].as_str() {
                                    Some("agent_message_chunk")
                                        if update["content"].is_object()
                                            && update["content"]["type"] == "text"
                                            && update["content"]["text"].is_string() =>
                                    {
                                        let text =
                                            update["content"]["text"].as_str().unwrap_or_default();
                                        machine.answer.push_str(text);
                                        let text = machine.shown.push(text);
                                        show(&resources, machine.run_id(), text)?;
                                    }
                                    // Plan in chat 1.3: the agent's plan, whole on each update, as the plan the chat draws.
                                    Some("plan" | "plan_update") => {
                                        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                                        if let Some(plan) = codevalanche_acp_client::plan_envelope(update, &now) {
                                            resources
                                                .sink
                                                .commit(json!({"kind":"stdout","text":format!("{plan}
")}))
                                                .map_err(|e| e.code)?;
                                        }
                                    }
                                    Some("tool_call" | "tool_call_update") => {
                                        calls.announced(MCP_SERVER_NAME, update);
                                        // What was written before the tool is shown before it.
                                        let rest = machine.shown.flush();
                                        show(&resources, machine.run_id(), rest)?;
                                        let content = codevalanche_deepseek_launcher::DeepseekProjection::semantic_content("acp", &json!({"update": update}));
                                        resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"stream_json","content":content}})).map_err(|e| e.code)?;
                                    }
                                    Some("config_option_update")
                                        if update["configOptions"].is_array() =>
                                    {
                                        machine.session["configOptions"] =
                                            update["configOptions"].clone()
                                    }
                                    _ => {}
                                }
                            }
                            AcpEvent::PermissionRequest { id, params, .. } => {
                                let valid = codevalanche_acp_client::validate_permission(&params)
                                    && machine.session_id.as_deref()
                                        == params["sessionId"].as_str()
                                    && params["options"].as_array().is_some_and(|o| {
                                        o.iter().all(
                                            codevalanche_acp_client::validate_permission_option,
                                        )
                                    });
                                let title = params["toolCall"]["title"]
                                    .as_str()
                                    .filter(|t| !t.is_empty());
                                if valid
                                    && title.is_some()
                                    && !requests.contains_key(&id.to_string())
                                {
                                    let reaction = machine.run.mcp.is_some() && calls.is_app_reaction(MCP_SERVER_NAME, &params);
                                    resources
                                        .sink
                                        .commit(json!({"type":"permission_request","id":id,"params":params,"appReaction":reaction}))
                                        .map_err(|e| e.code)?;
                                    requests.insert(id.to_string(), (id.clone(), params.clone()));
                                } else if !requests.contains_key(&id.to_string()) {
                                    write(&mut process, &permission_response(&id, &params, None))?;
                                }
                            }
                            AcpEvent::UnknownRequest { id, .. } => {
                                write(
                                    &mut process,
                                    &json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not supported"}}),
                                )?;
                            }
                            _ => {}
                        }
                    }
                    if finished {
                        break;
                    }
                }
                Ok(())
            })();
            // The turn ended with no answer: what waited is shown all the same.
            let rest = machine.shown.flush();
            let left = show(&resources, machine.run_id(), rest);
            run_result = run_result.and(left);
            let stopped = owned && inbox.stop_requested() && !inbox.completed_answer.load(std::sync::atomic::Ordering::Acquire);
            if run_result.is_ok() && (inbox.completed_answer.load(std::sync::atomic::Ordering::Acquire) || stopped) {
                // n10 NATIV / B2-stop2: after its session cancel the CLI and
                // what the agent started are held, as after an answer.
                let mut held = super::owned_idle::hold_for_next_turn(&resources, &inbox, &mut process, ActorResult {
                    identity: inbox.identity(), answer: codevalanche_agent_process::redaction::answer(&machine.answer),
                    outcome: if stopped { ActorOutcome::Stopped } else { ActorOutcome::Completed }, usage: None, context: None,
                });
                loop {
                    match held {
                        // B2-stop4: the next turn of the conversation in this held CLI.
                        Ok(Some((turn, reply))) => match take_turn(&mut process, &mut machine, *turn, &mut adopted_tools) {
                            Ok(taken) => {
                                handed_over.push(std::mem::replace(&mut resources, taken));
                                inbox.adopted();
                                let _ = reply.try_send(ControlReply::Accepted);
                                direct_exit_observed = None;
                                continue 'turns;
                            }
                            Err(refused) => {
                                let _ = reply.try_send(ControlReply::Refused(refused.clone()));
                                // RV1 F1 (no-kill rule): a refused hand-off with a
                                // live CLI and session keeps it held for its run.
                                if refused != "acp_held_session_gone" && process.child_exit_code().is_none() {
                                    held = super::owned_idle::keep_holding(&resources, &inbox, &mut process);
                                    continue;
                                }
                                run_result = Err(refused);
                            }
                        },
                        Ok(None) => run_result = Ok(()),
                        Err(error) => run_result = Err(error),
                    }
                    break;
                }
            }
            break;
            }
            let _ = process
                .stop_and_drain()
                .map_err(|_| "acp_process_cleanup_unconfirmed")?;
            closure = process.closure_confirmed();
            resources
                .sink
                .result(ActorResult {
                    identity: inbox.identity(),
                    answer: codevalanche_agent_process::redaction::answer(&machine.answer),
                    outcome: outcome(
                        &run_result,
                        inbox.stop_requested() || inbox.retire_requested(),
                    ),
                    usage: None,
                    context: None,
                })
                .map_err(|e| e.code)?;
            run_result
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

fn option_id(option: &Value) -> Option<&str> {
    option["optionId"].as_str().filter(|id| !id.is_empty())
}
/// "Don't ask again" as the card may offer it: only when the agent offers it
/// for this request, under the agent's own name for it. It is the option
/// `permission_response` answers with. ACP does not say how long an agent
/// remembers, so the card promises no end.
pub fn always_offer(params: &Value) -> Option<Value> {
    let offered = params["options"].as_array()?.iter().find(|o| o["kind"] == "allow_always")?;
    option_id(offered)?;
    let name = offered["name"].as_str().map(codevalanche_agent_process::redaction::diagnostic);
    Some(json!({"scope":"persistent","rules":name.into_iter().collect::<Vec<_>>()}))
}
/// Puts that offer on the card, when there is one.
pub(crate) fn offer_always(card: &mut Value, params: &Value) {
    if let Some(offer) = always_offer(params) {
        card["allowAlways"] = offer;
    }
}
/// The reply to `session/request_permission`: the offered option of the wanted
/// kind, or `cancelled` (Node never invents or widens a choice).
pub fn permission_response(id: &Value, params: &Value, wanted: Option<&str>) -> Value {
    let selected = wanted
        .and_then(|kind| {
            params["options"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|o| o["kind"] == kind)
        })
        .and_then(option_id);
    let outcome = match selected {
        Some(option) => json!({"outcome":"selected","optionId":option}),
        None => json!({"outcome":"cancelled"}),
    };
    json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
}

#[test]
fn mission_launch_uses_only_an_advertised_full_mode() {
    let legacy = json!({"modes":{"availableModes":[{"id":"plan"},{"id":"yolo"}]}});
    assert_eq!(project_mode(&legacy).as_deref(), Some("yolo"));
    let grouped = json!({"configOptions":[{"category":"mode","id":"permissions","type":"select",
        "options":[{"group":"modes","options":[{"value":"default"},{"value":"bypassPermissions"}]}]}]});
    assert_eq!(project_mode(&grouped).as_deref(), Some("bypassPermissions"));
    assert_eq!(project_mode(&json!({"modes":{"availableModes":[{"id":"plan","name":"full"}]}})), None);
    assert_eq!(project_mode(&json!({})), None);
}

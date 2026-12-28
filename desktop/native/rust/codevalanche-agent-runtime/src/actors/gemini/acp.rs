//! A Gemini turn that is offered the app's own tools. The headless CLI takes
//! MCP servers only from settings files (and 0.68 ignores the ones the app
//! may point it at); its own ACP mode takes them when a session opens and
//! changes no settings. This speaks that protocol for one turn and tells it as
//! the headless stream-json lines, so everything after it reads one format.
use codevalanche_acp_client::{build_permission_response, AcpClient, AcpConfig, AcpEvent, PermissionDecision};
use serde_json::{json, Map, Value};
use std::{path::PathBuf, time::{Duration, Instant}};

/// What the turn's session opens with, beside the MCP server the run owns.
pub struct AcpTurn {
    pub cwd: PathBuf,
    /// The turn's files: named to the CLI, which reads them itself.
    pub files: Vec<PathBuf>,
    pub server_name: String,
}

/// The CLI answers `initialize` before it signs in or starts any server.
const INITIALIZE_WAIT: Duration = Duration::from_secs(60);
/// Opening the session signs in; with a sign-in that no longer works the CLI
/// asks for a new one, on a page or a line nobody sees, and does not answer.
const SESSION_WAIT: Duration = Duration::from_secs(120);
/// A tool's shown output; a longer line would be dropped whole by its reader.
const MAX_OUTPUT_CHARS: usize = 100_000;

#[derive(Default, Debug)]
pub(super) struct Step {
    /// Written to the CLI at once.
    pub frames: Vec<Value>,
    /// Written under the model's prompt hold.
    pub prompt: Option<Value>,
    /// The headless lines this says.
    pub lines: String,
}
impl Step {
    fn line(&mut self, line: Value) {
        self.lines.push_str(&line.to_string());
        self.lines.push('\n');
    }
}

pub(super) struct Dialogue {
    client: AcpClient,
    session: Value,
    prompt: Value,
    resume: Option<String>,
    model: String,
    server_name: String,
    open: bool,
    /// The CLI answered the prompt (or refused a step before it).
    pub ended: bool,
    /// The session to continue is not there.
    pub session_missing: bool,
}

impl Dialogue {
    pub fn new(config: &super::GeminiRun) -> Option<Self> {
        let turn = config.acp.as_ref()?;
        let mut session = json!({"cwd": turn.cwd, "mcpServers": config.mcp.as_ref().map(|mcp| server(&turn.server_name, mcp)).into_iter().collect::<Vec<_>>()});
        if let Some(resume) = &config.resume_session_id {
            session["sessionId"] = json!(resume);
        }
        let mut prompt = vec![json!({"type":"text","text":config.prompt})];
        prompt.extend(turn.files.iter().map(|file| json!({
            "type":"resource_link",
            "name":file.file_name().map(|name| name.to_string_lossy()),
            // The CLI takes the text after `file://` as the path, undecoded.
            "uri":format!("file://{}", file.display()),
        })));
        Some(Self {
            client: AcpClient::with_legacy_ingress(AcpConfig::default()),
            session,
            prompt: json!(prompt),
            resume: config.resume_session_id.clone(),
            model: config.selected_model.clone(),
            server_name: turn.server_name.clone(),
            open: false,
            ended: false,
            session_missing: false,
        })
    }
    pub fn begin(&mut self) -> Result<Value, String> {
        self.client
            .request_with_timeout("initialize", json!({"protocolVersion":1,"clientCapabilities":{}}), INITIALIZE_WAIT)
            .map_err(|e| e.code)
    }
    pub fn timed_out(&mut self) -> bool {
        !self.client.expire_timeouts(Instant::now()).is_empty()
    }
    pub fn feed(&mut self, bytes: &[u8]) -> Result<Step, String> {
        let mut step = Step::default();
        for event in self.client.feed(bytes).map_err(|e| e.code)? {
            if !self.ended {
                self.event(event, &mut step)?;
            }
        }
        Ok(step)
    }
    fn event(&mut self, event: AcpEvent, step: &mut Step) -> Result<(), String> {
        match event {
            AcpEvent::Response { method, result, .. } => match method.as_str() {
                "initialize" => {
                    let method = if self.resume.is_some() { "session/load" } else { "session/new" };
                    step.frames.push(self.client.request_with_timeout(method, self.session.clone(), SESSION_WAIT).map_err(|e| e.code)?);
                }
                "session/new" | "session/load" => {
                    let session = self.resume.clone().map_or_else(|| result["sessionId"].clone(), Value::String);
                    let model = result["models"]["currentModelId"].as_str().unwrap_or(&self.model);
                    step.line(json!({"type":"init","session_id":session,"model":model}));
                    self.open = true;
                    step.prompt = Some(self.client.request("session/prompt", json!({"sessionId":session,"prompt":self.prompt})).map_err(|e| e.code)?);
                }
                _ => {
                    self.ended = true;
                    step.line(answered(&result));
                }
            },
            AcpEvent::ErrorResponse { error, .. } => {
                self.ended = true;
                let message = error["message"].as_str().unwrap_or("");
                let details = error["data"]["details"].as_str().unwrap_or("");
                self.session_missing = !self.open && self.resume.is_some()
                    && super::NO_SESSION.iter().filter_map(|said| said.rsplit(": ").next()).any(|said| message.contains(said) || details.contains(said));
                let mut text = message.to_owned();
                if !details.is_empty() && details != message {
                    text = format!("{text}: {details}");
                }
                if !error["code"].is_null() {
                    text = format!("{text} (code {})", error["code"]);
                }
                step.line(json!({"type":"result","status":"error","error":{"type":"gemini_acp_error","message":text}}));
            }
            // `session/load` replays the conversation first: already shown.
            AcpEvent::SessionUpdate { params, .. } if self.open => self.update(&params["update"], step),
            // As in the headless CLI: a tool that would ask is not run. The
            // app's own reaction is the one it answers yes to.
            AcpEvent::PermissionRequest { id, params, .. } => {
                let reaction = crate::runtime::reaction_requests::gemini_asks_for_it(&self.server_name, &params);
                let decision = if reaction { PermissionDecision::AllowOnce } else { PermissionDecision::Deny };
                step.frames.push(build_permission_response(&id, &params, decision).map_err(|e| e.code)?);
            }
            AcpEvent::UnknownRequest { id, .. } => {
                step.frames.push(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}));
            }
            _ => {}
        }
        Ok(())
    }
    fn update(&self, update: &Value, step: &mut Step) {
        let id = &update["toolCallId"];
        match update["sessionUpdate"].as_str().unwrap_or("") {
            "agent_message_chunk" => {
                if let Some(text) = update["content"]["text"].as_str() {
                    step.line(json!({"type":"message","role":"assistant","content":text,"delta":true}));
                }
            }
            "tool_call" => {
                let name = tool_name(id.as_str().unwrap_or(""), update["kind"].as_str().unwrap_or(""));
                step.line(json!({"type":"tool_use","tool_id":id,"tool_name":name,"parameters":parameters(&name, update)}));
            }
            "tool_call_update" => {
                let output = output(update);
                match update["status"].as_str() {
                    Some("completed") => step.line(json!({"type":"tool_result","tool_id":id,"status":"success","output":output})),
                    Some("failed") => step.line(json!({"type":"tool_result","tool_id":id,"status":"error","output":output,"error":{"message":output}})),
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

/// The run's MCP server as ACP names one.
fn server(name: &str, mcp: &crate::actors::mcp::McpOwner) -> Value {
    let server = mcp.server();
    let env: Vec<Value> = server["env"].as_object().into_iter().flatten().map(|(name, value)| json!({"name":name,"value":value})).collect();
    json!({"name":name,"command":server["command"],"args":server["args"].as_array().cloned().unwrap_or_default(),"env":env})
}

fn answered(result: &Value) -> Value {
    let usage = &result["usage"];
    let models: Map<String, Value> = result["_meta"]["quota"]["model_usage"].as_array().into_iter().flatten().filter_map(|used| {
        let (input, output) = (used["token_count"]["input_tokens"].as_u64()?, used["token_count"]["output_tokens"].as_u64()?);
        Some((used["model"].as_str()?.to_owned(), json!({"total_tokens":input + output,"input_tokens":input,"output_tokens":output})))
    }).collect();
    let stats = json!({"total_tokens":usage["totalTokens"],"input_tokens":usage["inputTokens"],"output_tokens":usage["outputTokens"],"cached":usage["cachedReadTokens"],"models":models});
    match result["stopReason"].as_str().unwrap_or("") {
        "end_turn" | "max_tokens" => json!({"type":"result","status":"success","stats":stats}),
        reason => json!({"type":"result","status":"error","error":{"type":"gemini_acp_stop","message":format!("Gemini CLI ended the turn: {reason}")},"stats":stats}),
    }
}

/// ACP carries no tool name, but the CLI's call ids begin with it:
/// `<name>__<id>`, or `<name>-<time>-<n>` when the model gave no id.
fn tool_name(id: &str, kind: &str) -> String {
    if let Some((name, _)) = id.rsplit_once("__").filter(|(name, _)| !name.is_empty()) {
        return name.into();
    }
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let mut parts = id.rsplitn(3, '-');
    if let (Some(count), Some(time), Some(name)) = (parts.next(), parts.next(), parts.next()) {
        if digits(count) && time.len() >= 13 && digits(time) && !name.is_empty() {
            return name.into();
        }
    }
    match kind {
        "execute" => "run_shell_command",
        "read" => "read_file",
        "edit" => "replace",
        "search" => "grep_search",
        "fetch" => "web_fetch",
        "" => "tool",
        other => other,
    }.into()
}

/// The arguments the steps show, from what ACP says of the call.
fn parameters(name: &str, update: &Value) -> Value {
    let title = &update["title"];
    let path = &update["locations"][0]["path"];
    match name {
        "run_shell_command" => json!({"command":title}),
        "read_file" | "write_file" | "replace" => json!({"file_path":if path.is_string() { path } else { title }}),
        "glob" | "grep_search" => json!({"pattern":title,"dir_path":path}),
        "list_directory" => json!({"dir_path":if path.is_string() { path } else { title }}),
        "web_fetch" => json!({"prompt":title}),
        "google_web_search" => json!({"query":title}),
        _ => json!({}),
    }
}

fn output(update: &Value) -> String {
    let text = update["content"].as_array().into_iter().flatten().filter_map(|part| part["content"]["text"].as_str()).collect::<Vec<_>>().join("\n");
    text.chars().take(MAX_OUTPUT_CHARS).collect()
}

#[cfg(test)]
#[path = "acp_tests.rs"]
mod tests;

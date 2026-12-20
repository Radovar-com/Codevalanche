//! One `session/prompt`: the agent loop over the engine's chat-completions
//! facade, with the composition's persona, tools, approval policy and
//! compaction (`codevalanche-deepseek-acp.cordis.yml`).
use super::http::{self, Endpoint, HttpError};
use super::tools::{self, ToolHost};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};

/// The composition's `persona`, verbatim. O35-D1: it promises only what the
/// tools do (the file tools stop at the working directory; bash does not).
const PERSONA: &str = "You are a coding assistant powered by the {{model}} model. Your working directory is {{cwd}}. Your file tools (read_file, write_file, edit_file, list_directory, search_files) reach only files inside it; a `[sandbox: file access denied \u{2026}]` result from them is policy, not a command bug. Your bash tool starts in the working directory and may need the owner's approval, but it is not confined to it: keep its commands inside the working directory.\n\nVerify your work by running the code or tests. Keep answers brief and factual.\n";
/// `acp-agent.workspaceContext.maxBytes`.
const WORKSPACE_CONTEXT_BYTES: usize = 65_536;
/// The declared model's `contextWindow`.
pub const CONTEXT_WINDOW: usize = 32_768;
/// `compaction-basic`: threshold 0.8, retain 0.08, 8192 summary tokens, one retry.
const COMPACTION_THRESHOLD: f64 = 0.8;
const COMPACTION_RETAIN: f64 = 0.08;
const COMPACTION_TOKENS: u64 = 8192;
const COMPACTION_RETRIES: usize = 1;
/// Model calls per prompt before the turn ends `max_turn_requests`.
pub const MAX_MODEL_CALLS: usize = 64;
const ERROR_BODY_LIMIT: usize = 2048;

pub struct ModelRoute {
    pub base_url: String,
    pub token: String,
    pub model: String,
}

pub struct Session {
    pub id: String,
    pub cwd: std::path::PathBuf,
    pub messages: Vec<Value>,
    /// The MCP servers `session/new` gave (none for most sessions).
    pub mcp: std::sync::Arc<super::mcp::McpTools>,
}

/// The host side of a turn: frames to the client, a permission question, Stop.
pub trait TurnIo {
    fn notify(&self, update: Value);
    /// The option the client selected, or `None` (cancelled / no answer).
    fn ask(&self, tool_call: Value, options: Value) -> Option<String>;
    fn cancelled(&self) -> &AtomicBool;
}

pub fn system_prompt(model: &str, cwd: &std::path::Path) -> String {
    let mut prompt = PERSONA.replace("{{model}}", model).replace("{{cwd}}", &cwd.to_string_lossy());
    for name in ["AGENTS.md"] {
        let path = cwd.join(name);
        if let Ok(bytes) = std::fs::read(&path) {
            let mut end = bytes.len().min(WORKSPACE_CONTEXT_BYTES);
            while end > 0 && std::str::from_utf8(&bytes[..end]).is_err() {
                end -= 1;
            }
            let text = String::from_utf8_lossy(&bytes[..end]);
            prompt.push_str(&format!("\n# {name}\n\n{text}\n"));
        }
    }
    prompt
}

fn estimate(messages: &[Value]) -> usize {
    messages.iter().map(|m| serde_json::to_string(m).map(|s| s.len()).unwrap_or(0)).sum::<usize>() / 4
}

enum Streamed {
    Done { text: String, calls: Vec<(String, String, String)> },
}

/// One streamed completion. Text deltas are forwarded as they arrive.
fn complete(route: &ModelRoute, body: Value, io: &dyn TurnIo, forward: bool) -> Result<Streamed, HttpError> {
    let endpoint = Endpoint::parse(&route.base_url, "/chat/completions")?;
    let cancel = io.cancelled();
    let mut response = http::post_json(&endpoint, &route.token, &body, cancel)?;
    if !(200..300).contains(&response.status) {
        let status = response.status;
        let text = response.text(cancel, ERROR_BODY_LIMIT)?;
        return Err(HttpError::Status(status, text.trim().to_owned()));
    }
    read_completion(|| response.next_bytes(cancel), io, forward)
}

fn read_completion(
    mut next: impl FnMut() -> Result<Option<Vec<u8>>, HttpError>,
    io: &dyn TurnIo,
    forward: bool,
) -> Result<Streamed, HttpError> {
    let mut buffer: Vec<u8> = Vec::new();
    let mut raw = Vec::new();
    let mut streaming: Option<bool> = None;
    let mut text = String::new();
    let mut calls: Vec<(String, String, String)> = Vec::new();
    let limit_error = || HttpError::Transport("model answer exceeds the limit".into());
    let mut remaining = super::INPUT_BYTES;
    let mut charge = |len: usize| {
        remaining = remaining.checked_sub(len).ok_or_else(limit_error)?;
        Ok::<(), HttpError>(())
    };
    let mut absorb = |delta: &Value, text: &mut String, calls: &mut Vec<(String, String, String)>| {
        if let Some(piece) = delta["content"].as_str().filter(|s| !s.is_empty()) {
            charge(piece.len())?;
            text.push_str(piece);
            if forward {
                io.notify(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":piece}}));
            }
        }
        for call in delta["tool_calls"].as_array().into_iter().flatten() {
            let index = call["index"].as_u64().unwrap_or(calls.len() as u64);
            if index >= 128 {
                return Err(limit_error());
            }
            let index = index as usize;
            while calls.len() <= index {
                calls.push(Default::default());
            }
            let entry = &mut calls[index];
            if let Some(id) = call["id"].as_str() {
                charge(id.len())?;
                entry.0 = id.to_owned();
            }
            if let Some(name) = call["function"]["name"].as_str() {
                charge(name.len())?;
                entry.1.push_str(name);
            }
            if let Some(arguments) = call["function"]["arguments"].as_str() {
                charge(arguments.len())?;
                entry.2.push_str(arguments);
            }
        }
        Ok(())
    };
    // Visit each byte once, even if a large line arrives a byte at a time.
    // End of input also closes a final complete JSON delta without LF.
    'read: loop {
        if io.cancelled().load(Ordering::Acquire) {
            return Err(HttpError::Cancelled);
        }
        let bytes = next()?;
        let eof = bytes.is_none();
        let data = bytes.as_deref().unwrap_or(b"\n");
        for part in data.split_inclusive(|b| *b == b'\n') {
            if streaming == Some(false) {
                if !eof {
                    if part.len() > super::INPUT_BYTES - raw.len() {
                        return Err(limit_error());
                    }
                    raw.extend_from_slice(part);
                }
                continue;
            }
            let piece = part.strip_suffix(b"\n").unwrap_or(part);
            if piece.len() > super::INPUT_BYTES - buffer.len() {
                return Err(limit_error());
            }
            buffer.extend_from_slice(piece);
            if piece.len() == part.len() {
                continue;
            }
            let line = String::from_utf8_lossy(&buffer);
            let line = line.trim();
            if let Some(payload) = line.strip_prefix("data:") {
                streaming = Some(true);
                let payload = payload.trim();
                if payload == "[DONE]" {
                    break 'read;
                }
                if let Ok(chunk) = serde_json::from_str::<Value>(payload) {
                    if chunk.get("error").is_some() {
                        return Err(HttpError::Transport(chunk["error"]["message"].as_str().unwrap_or("stream error").to_owned()));
                    }
                    absorb(&chunk["choices"][0]["delta"], &mut text, &mut calls)?;
                }
            } else if streaming.is_none() && !line.is_empty() && !line.starts_with(':') {
                // A server that ignored stream: true answers one JSON body.
                streaming = Some(false);
                raw = std::mem::take(&mut buffer);
                if !eof {
                    if raw.len() == super::INPUT_BYTES {
                        return Err(limit_error());
                    }
                    raw.push(b'\n');
                }
            }
            buffer.clear();
        }
        if eof {
            break;
        }
    }
    if streaming != Some(true) {
        let whole: Value = serde_json::from_slice(&raw).map_err(|_| HttpError::Transport("unreadable model answer".into()))?;
        let message = &whole["choices"][0]["message"];
        let mut delta = message.clone();
        if let Some(calls) = delta["tool_calls"].as_array_mut() {
            for (index, call) in calls.iter_mut().enumerate() {
                call["index"] = json!(index);
            }
        }
        absorb(&delta, &mut text, &mut calls)?;
    }
    let calls = calls
        .into_iter()
        .enumerate()
        .filter(|(_, (_, name, _))| !name.is_empty())
        .map(|(index, (id, name, args))| (if id.is_empty() { format!("call_{index}") } else { id }, name, args))
        .collect();
    Ok(Streamed::Done { text, calls })
}

/// Summarise everything between the system prompt and the retained tail.
fn compact(route: &ModelRoute, session: &mut Session, io: &dyn TurnIo) -> Result<(), HttpError> {
    if estimate(&session.messages) as f64 <= COMPACTION_THRESHOLD * CONTEXT_WINDOW as f64 || session.messages.len() < 3 {
        return Ok(());
    }
    let budget = (COMPACTION_RETAIN * CONTEXT_WINDOW as f64) as usize;
    let mut start = session.messages.len() - 1;
    while start > 1 && estimate(&session.messages[start - 1..]) <= budget {
        start -= 1;
    }
    // Never split a tool result from the assistant message that asked for it.
    while start > 1 && session.messages[start]["role"] == "tool" {
        start -= 1;
    }
    if start <= 1 {
        return Ok(());
    }
    let history = serde_json::to_string(&session.messages[1..start]).unwrap_or_default();
    let body = json!({"model":route.model,"stream":false,"max_tokens":COMPACTION_TOKENS,"messages":[
        {"role":"system","content":"Summarize the conversation below so the task can continue. Keep file paths, decisions, results and open steps."},
        {"role":"user","content":history}]});
    let mut attempt = 0;
    let summary = loop {
        match complete(route, body.clone(), io, false) {
            Ok(Streamed::Done { text, .. }) => break text,
            Err(HttpError::Cancelled) => return Err(HttpError::Cancelled),
            Err(error) if attempt >= COMPACTION_RETRIES => return Err(error),
            Err(_) => attempt += 1,
        }
    };
    let tail = session.messages.split_off(start);
    session.messages.truncate(1);
    session.messages.push(json!({"role":"user","content":format!("Summary of the earlier conversation:\n{summary}")}));
    session.messages.extend(tail);
    Ok(())
}

/// Runs the prompt to its stop reason (`end_turn`, `cancelled`,
/// `max_turn_requests`); an error is the message the JSON-RPC error carries.
pub fn run(route: &ModelRoute, host: &ToolHost, session: &mut Session, prompt: &str, io: &dyn TurnIo) -> Result<&'static str, String> {
    session.messages.push(json!({"role":"user","content":prompt}));
    let cancelled = || io.cancelled().load(Ordering::Acquire);
    let servers = session.mcp.clone();
    let mut offered = tools::definitions();
    if let Some(list) = offered.as_array_mut() {
        list.extend(servers.definitions().cloned());
    }
    for _ in 0..MAX_MODEL_CALLS {
        if cancelled() {
            return Ok("cancelled");
        }
        match compact(route, session, io) {
            Err(HttpError::Cancelled) => return Ok("cancelled"),
            Err(error) => return Err(error.to_string()),
            Ok(()) => {}
        }
        let body = json!({"model":route.model,"messages":session.messages,"tools":offered,"tool_choice":"auto","stream":true});
        let (text, calls) = match complete(route, body, io, true) {
            Ok(Streamed::Done { text, calls }) => (text, calls),
            Err(HttpError::Cancelled) => return Ok("cancelled"),
            Err(error) => return Err(error.to_string()),
        };
        let mut assistant = json!({"role":"assistant","content":if text.is_empty() { Value::Null } else { json!(text) }});
        if !calls.is_empty() {
            assistant["tool_calls"] = json!(calls.iter().map(|(id, name, args)| json!({"id":id,"type":"function","function":{"name":name,"arguments":args}})).collect::<Vec<_>>());
        }
        session.messages.push(assistant);
        if calls.is_empty() {
            return Ok("end_turn");
        }
        for (id, name, raw) in calls {
            if cancelled() {
                session.messages.push(json!({"role":"tool","tool_call_id":id,"content":"cancelled"}));
                continue;
            }
            let args: Value = serde_json::from_str(if raw.trim().is_empty() { "{}" } else { &raw }).unwrap_or(Value::Null);
            let plan = tools::plan(&name, &args, host.policy);
            let locations: Vec<Value> = plan.locations.iter().map(|p| json!({"path":p})).collect();
            let tool_call = json!({"toolCallId":id,"title":plan.title,"kind":plan.kind,"rawInput":args,"locations":locations});
            let mut announced = tool_call.clone();
            announced["sessionUpdate"] = json!("tool_call");
            announced["status"] = json!("pending");
            io.notify(announced);
            let (ok, output) = if !args.is_object() {
                (false, "the tool arguments are not a JSON object".to_owned())
            } else if plan.needs_approval
                && io.ask(tool_call, json!([
                    {"optionId":"allow-once","name":"Allow once","kind":"allow_once"},
                    {"optionId":"reject-once","name":"Reject","kind":"reject_once"}]))
                    .as_deref() != Some("allow-once")
            {
                (false, "The user rejected this tool call.".to_owned())
            } else {
                io.notify(json!({"sessionUpdate":"tool_call_update","toolCallId":id,"status":"in_progress"}));
                if servers.offers(&name) { servers.call(&name, &args, io.cancelled()) } else { host.run(&name, &args, io.cancelled()) }
            };
            io.notify(json!({"sessionUpdate":"tool_call_update","toolCallId":id,"status":if ok {"completed"} else {"failed"},
                "content":[{"type":"content","content":{"type":"text","text":output}}]}));
            session.messages.push(json!({"role":"tool","tool_call_id":id,"content":output}));
        }
    }
    Ok(if cancelled() { "cancelled" } else { "max_turn_requests" })
}

#[cfg(test)]
mod o35_d1_persona_tests {
    /// O35-D1: the persona promises only what the tools do. The file tools
    /// stop at the working directory; bash runs there but is not confined
    /// to it, so it is never called a file sandbox.
    #[test]
    fn n10_o35_d1_the_persona_never_promises_a_bash_file_sandbox() {
        let prompt = super::system_prompt("m", std::path::Path::new("/w"));
        assert!(!prompt.contains("bash tool runs under a file sandbox"), "{prompt}");
        assert!(prompt.contains("not confined"), "the persona says what bash really is: {prompt}");
    }

    /// The composition file carries the same persona as the native turn.
    #[test]
    fn n10_o35_d1_the_composition_persona_is_the_native_one() {
        let yml = include_str!("../../../../../harnesses/codevalanche-deepseek-acp.cordis.yml");
        let block = yml.split("persona: |\n").nth(1).unwrap();
        let persona: String = block
            .lines()
            .take_while(|l| l.is_empty() || l.starts_with("      "))
            .map(|l| format!("{}\n", l.strip_prefix("      ").unwrap_or(l)))
            .collect();
        let persona = persona.trim_end().to_owned() + "\n";
        assert_eq!(persona, super::PERSONA);
    }
}

#[cfg(test)]
#[path = "turn_pressure_tests.rs"]
mod pressure_tests;

//! Developer-only ACP agent fixture for the connection actor. A scripted agent:
//! no provider, account or profile access. Behaviour comes from `FN3_ACP_*`
//! variables; every received frame is appended to `FN3_FIXTURE_LOG`.
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

fn emit(value: Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}
fn env_json(name: &str, default: Value) -> Value {
    std::env::var(name)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(default)
}
/// `FN3_ACP_LEVELS`: `[["model", ["high", "low"]], ...]`. As real agents do, the
/// session names only the levels of the model in use, the first one chosen.
struct Leveled {
    models: Vec<(String, Vec<String>)>,
    model: usize,
    level: String,
}
impl Leveled {
    fn read() -> Option<Self> {
        let models: Vec<(String, Vec<String>)> = serde_json::from_str(&std::env::var("FN3_ACP_LEVELS").ok()?).unwrap();
        let level = models[0].1.first().cloned().unwrap_or_default();
        Some(Self { models, model: 0, level })
    }
    fn set(&mut self, config: &str, value: &str) -> bool {
        if config == "model" {
            let Some(model) = self.models.iter().position(|(id, _)| id == value) else { return false };
            self.model = model;
            self.level = self.models[model].1.first().cloned().unwrap_or_default();
            return true;
        }
        let known = self.models[self.model].1.iter().any(|level| level == value);
        if known {
            self.level = value.to_owned();
        }
        known
    }
    fn options(&self) -> Value {
        let named = |ids: Vec<&String>| ids.into_iter().map(|id| json!({"value":id,"name":format!("{id} by the agent")})).collect::<Vec<_>>();
        let (id, levels) = &self.models[self.model];
        let mut options = vec![json!({"id":"model","category":"model","type":"select","currentValue":id,"options":named(self.models.iter().map(|m| &m.0).collect())})];
        if !levels.is_empty() {
            options.push(json!({"id":"effort","category":"thought_level","type":"select","currentValue":self.level,"options":named(levels.iter().collect())}));
        }
        Value::Array(options)
    }
}
fn main() {
    // `agy --version`: the person's own Antigravity CLI answers with its version line.
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", std::env::var("FN3_ACP_VERSION").unwrap_or_else(|_| "1.5.13".into()));
        return;
    }
    let mut log = std::env::var_os("FN3_FIXTURE_LOG").map(|path| {
        scratch_append(path)
            .unwrap()
    });
    let capabilities = env_json("FN3_ACP_CAPS", json!({"loadSession": true}));
    let auth = env_json("FN3_ACP_AUTH", json!([]));
    let extra = env_json("FN3_ACP_SESSION_EXTRA", json!({}));
    let stop = std::env::var("FN3_ACP_STOP").unwrap_or_else(|_| "end_turn".into());
    let mut session = "agent-session-1".to_owned();
    let mut pending_prompt: Option<Value> = None;
    let mut leveled = Leveled::read();
    for line in io::stdin().lock().lines() {
        let line = line.unwrap();
        if let Some(log) = &mut log {
            writeln!(log, "{line}").unwrap();
            log.flush().unwrap();
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        // The answer to the permission question this agent asked.
        if frame.get("method").is_none() && frame["id"] == json!("perm-1") {
            let outcome = frame["result"]["outcome"].clone();
            emit(
                json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":format!("permission:{}", outcome)}}}}),
            );
            if let Some(prompt) = pending_prompt.take() {
                emit(json!({"jsonrpc":"2.0","id":prompt["id"],"result":{"stopReason":stop}}));
            }
            continue;
        }
        let id = frame["id"].clone();
        let reply = |result: Value| emit(json!({"jsonrpc":"2.0","id":id,"result":result}));
        match frame["method"].as_str() {
            Some("initialize") => reply(
                json!({"protocolVersion":1,"agentInfo":{"name":"fixture-agent","version":"1"},"agentCapabilities":capabilities,"authMethods":auth}),
            ),
            Some("authenticate") => {
                // A signed-out `agy acp`: it prints its Google sign-in link instead of answering,
                // and answers once the browser sign-in completes.
                if let Ok(link) = std::env::var("FN3_ACP_SIGN_IN_LINK") {
                    let mut out = io::stdout().lock();
                    writeln!(out, "Open the following link to authenticate the ACP server: {link}").unwrap();
                    out.flush().unwrap();
                    if std::env::var_os("FN3_ACP_SIGN_IN_COMPLETES").is_none() {
                        continue;
                    }
                }
                reply(json!({}))
            }
            Some("session/new") | Some("session/load") => {
                if frame["method"] == "session/load" {
                    session = frame["params"]["sessionId"]
                        .as_str()
                        .unwrap_or("agent-session-1")
                        .to_owned();
                }
                if std::env::var_os("FN3_ACP_RPC_ERROR").is_some() {
                    emit(
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":"fixture refusal"}}),
                    );
                    continue;
                }
                let mut result = if frame["method"] == "session/new" {
                    json!({"sessionId":session})
                } else {
                    json!({})
                };
                if let (Some(result), Some(extra)) = (result.as_object_mut(), extra.as_object()) {
                    result.extend(extra.clone());
                }
                if let Some(leveled) = &leveled {
                    result["configOptions"] = leveled.options();
                }
                reply(result)
            }
            Some("session/set_config_option") => {
                let config = frame["params"]["configId"].clone();
                if let Some(leveled) = &mut leveled {
                    if std::env::var("FN3_ACP_LEVELS_SILENT").is_ok_and(|model| frame["params"]["value"] == model) {
                        continue;
                    }
                    if leveled.set(config.as_str().unwrap(), frame["params"]["value"].as_str().unwrap()) {
                        reply(json!({"configOptions":leveled.options()}));
                    } else {
                        emit(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"unknown value"}}));
                    }
                    continue;
                }
                let value = if std::env::var_os("FN3_ACP_UNCONFIRMED").is_some() {
                    json!("other")
                } else {
                    frame["params"]["value"].clone()
                };
                reply(json!({"configOptions":[{"id":config,"type":"select","currentValue":value}]}))
            }
            Some("session/set_model") | Some("session/set_mode") => reply(json!({})),
            Some("session/prompt") => {
                if frame["params"]["prompt"][0]["text"] == "pause for cancellation" {
                    pending_prompt = Some(frame);
                    continue;
                }
                if std::env::var_os("FN3_ACP_TOOL").is_some() {
                    // A call of its own, or the plain one.
                    let announced = std::env::var("FN3_ACP_TOOL").ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(Value::is_object)
                        .unwrap_or_else(|| json!({"sessionUpdate":"tool_call","toolCallId":"t1","title":"Read","status":"pending"}));
                    emit(
                        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":announced}}),
                    );
                }
                emit(
                    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"thinking"}}}}),
                );
                if let Ok(question) = std::env::var("FN3_ACP_PERMISSION") {
                    let tool = serde_json::from_str::<Value>(&question)
                        .unwrap_or(json!({"title":"Write file","kind":"edit"}));
                    emit(
                        json!({"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":session,"toolCall":tool,
                        "options":[{"optionId":"o-once","name":"Allow once","kind":"allow_once"},{"optionId":"o-always","name":"Always","kind":"allow_always"},{"optionId":"o-reject","name":"Reject","kind":"reject_once"}]}}),
                    );
                    pending_prompt = Some(frame);
                    // n10 B2 (acp Stop race): a busy agent that reads its next
                    // frame only after a while, as a real one may.
                    if let Some(ms) = std::env::var("FN3_ACP_SLOW_READ_MS").ok().and_then(|ms| ms.parse::<u64>().ok()) {
                        std::thread::sleep(std::time::Duration::from_millis(ms));
                    }
                    continue;
                }
                let whole = format!("answer:{}", frame["params"]["prompt"][0]["text"].as_str().unwrap_or(""));
                let chunks = std::env::var("FN3_ACP_CHUNKS").ok().and_then(|chunks| serde_json::from_str(&chunks).ok());
                for text in chunks.unwrap_or_else(|| vec![whole]) {
                    emit(
                        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}}),
                    );
                }
                emit(json!({"jsonrpc":"2.0","id":id,"result":{"stopReason":stop}}));
            }
            Some("session/cancel") if pending_prompt.as_ref().is_some_and(|p|
                p["params"]["prompt"][0]["text"] == "pause for cancellation") => {
                let prompt = pending_prompt.take().unwrap();
                emit(json!({"jsonrpc":"2.0","id":prompt["id"],"result":{"stopReason":"cancelled"}}));
            }
            Some("session/cancel") => break,
            Some(_) if frame.get("id").is_some() => {
                emit(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"no"}}))
            }
            _ => {}
        }
    }
}

/// Probe output goes through the canonical scratch doors (P12).
fn scratch_append(path: impl AsRef<std::path::Path>) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::open_append(path.as_ref())
}

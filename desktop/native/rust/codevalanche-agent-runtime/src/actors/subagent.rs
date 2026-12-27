//! Subagent control (`codexCliSubagentControl.ts` and the POST
//! `runs/[runId]/subagents` route): a Stop or a message for one of a live
//! Codex run's own agents, on the connection the run holds open.
use super::ControlCommand;
use serde_json::{json, Value};

const CHILD_ID_SCALARS: usize = 256;
const MESSAGE_SCALARS: usize = 100_000;
const MESSAGE_ID_BYTES: usize = 200;

/// The route's `ControlBody` (zod 4: string lengths in code points, unknown
/// keys ignored). None is the route's 400 `subagent_control_invalid`.
pub fn command(body: &Value) -> Option<ControlCommand> {
    let bounded = |value: &Value, max: usize| {
        value.as_str().filter(|s| (1..=max).contains(&s.chars().count())).map(str::to_owned)
    };
    let child_id = bounded(&body["childId"], CHILD_ID_SCALARS)?;
    match body["action"].as_str()? {
        "stop" => Some(ControlCommand::Subagent { stop: true, child_id, message: String::new(), message_id: String::new() }),
        "message" => {
            let message = bounded(&body["message"], MESSAGE_SCALARS)?;
            let message_id = body["messageId"].as_str().filter(|id| {
                (1..=MESSAGE_ID_BYTES).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })?;
            Some(ControlCommand::Subagent { stop: false, child_id, message, message_id: message_id.into() })
        }
        _ => None,
    }
}

/// `createCodexCliSubagentControl`'s app-server request for one command, or
/// its refusal. `live` is false until the run's own turn started (the
/// incumbent registers the control only then: `run_not_live`); `lookup`
/// answers whether a thread is one of the run's agents, and its running turn.
pub fn request(
    stop: bool,
    child_id: &str,
    message: &str,
    message_id: &str,
    live: bool,
    lookup: &dyn Fn(&str) -> Option<Option<String>>,
) -> Result<(&'static str, Value), &'static str> {
    if !live {
        return Err("run_not_live");
    }
    let child = child_id.trim();
    let running = lookup(child).ok_or("child_unknown")?;
    if stop {
        let turn = running.ok_or("child_not_running")?;
        return Ok(("turn/interrupt", json!({"threadId":child,"turnId":turn})));
    }
    if message.trim().is_empty() {
        return Err("message_empty");
    }
    let input = json!([{"type":"text","text":message,"text_elements":[]}]);
    Ok(match running {
        Some(turn) => ("turn/steer", json!({"threadId":child,"expectedTurnId":turn,"input":input,"clientUserMessageId":message_id})),
        None => ("turn/start", json!({"threadId":child,"input":input})),
    })
}

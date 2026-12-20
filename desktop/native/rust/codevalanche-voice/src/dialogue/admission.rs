//! Actor, workspace, run and terminal-answer bindings.
use super::policy::parse_decision;
use super::session::validate_session;
use super::util::*;
use super::{Host, Outcome};
use serde_json::{json, Value};
pub(super) fn same_choice(left: &Value, right: &Value) -> bool {
    left.is_object()
        && right.is_object()
        && [
            "connectionId",
            "driverId",
            "modelId",
            "harnessId",
            "harnessConnectionId",
        ]
        .iter()
        .all(|key| left.get(*key) == right.get(*key))
}
pub(super) fn owned<H: Host>(host: &mut H, id: &str) -> Outcome<Value> {
    if !uuid(id) {
        return Err(fail("voice_dialogue_session_invalid", 400));
    }
    let session = host
        .read_session(id)?
        .ok_or_else(|| fail("voice_dialogue_session_missing", 404))?;
    validate_session(&session, id)?;
    let actor = host.actor();
    if text(&session, "tenantId") != actor.tenant_id || text(&session, "userId") != actor.user_id {
        return Err(fail("voice_dialogue_session_missing", 404));
    }
    let workspace = host.workspace(text(&session, "workspaceId"))?;
    if workspace["rootDir"] != session["workspaceRoot"] {
        return Err(fail("voice_dialogue_workspace_changed", 409));
    }
    let child = host
        .conversation(
            text(&session, "workspaceId"),
            text(&session, "conversationId"),
        )?
        .unwrap_or(Value::Null);
    if child["internalVoiceParentConversationId"] != session["parentConversationId"]
        || child["modelId"] != session["selectedModelId"]
    {
        return Err(fail("voice_dialogue_child_mismatch", 409));
    }
    Ok(session)
}
pub(super) fn bound_run<H: Host>(
    host: &mut H,
    id: &str,
    session: &Value,
    conversation: &str,
) -> Outcome<(Value, Vec<Value>)> {
    if !super::util::id(id) {
        return Err(fail("voice_dialogue_run_invalid", 400));
    }
    let (run, events) = host.run(id)?;
    if !events.iter().any(|event| event["kind"] == "run.started") {
        return Err(fail("voice_dialogue_run_missing", 404));
    }
    if run["actor"]["id"] != session["userId"]
        || run["workspace"]["id"] != session["workspaceId"]
        || run["workspace"]["conversationId"] != conversation
        || run["workspace"]["rootRef"] != format!("local:{}", text(session, "workspaceRoot"))
        || run["engine"]["selectedModelId"] != session["selectedModelId"]
        || !same_choice(&run["engine"]["modelChoice"], &session["modelChoice"])
    {
        return Err(fail("voice_dialogue_run_mismatch", 409));
    }
    Ok((run, events))
}
pub fn terminal_decision(run: &Value, events: &[Value], prompt: &str) -> Outcome<Value> {
    if run["status"] != "finished" || !has(run, "finishedAt") {
        return Err(fail("voice_dialogue_run_not_finished", 409));
    }
    let requests: Vec<_> = events
        .iter()
        .filter(|event| {
            event["kind"] == "tool.requested"
                && event["payload"]["capabilityId"] == "external_agent.run"
        })
        .collect();
    if requests.len() != 1
        || requests[0]["payload"]["input"]["prompt"] != prompt
        || requests[0]["payload"]["input"]["displayPrompt"] != prompt
    {
        return Err(fail("voice_dialogue_run_prompt_mismatch", 409));
    }
    let call = run["toolCalls"].as_array().and_then(|calls| {
        calls.iter().find(|call| {
            call.get("toolCallId") == requests[0]["payload"].get("toolCallId")
                && call["capabilityId"] == "external_agent.run"
                && call["status"] == "resolved"
        })
    });
    let answer = call
        .and_then(|call| call["output"]["assistantMessage"].as_str())
        .ok_or_else(|| fail("voice_dialogue_answer_missing", 422))?;
    parse_decision(answer)
}
fn worker_text(run: &Value) -> Option<&str> {
    run["toolCalls"]
        .as_array()?
        .iter()
        .rev()
        .find(|call| call["capabilityId"] == "external_agent.run" && call["status"] == "resolved")
        .and_then(|call| call["output"]["assistantMessage"].as_str())
        .map(trimmed)
        .filter(|value| !value.is_empty())
}
/// UTF-8 preview for native display. Prompt serialization uses the lossless
/// JSON projection when a UTF-16 cut splits a surrogate pair.
pub fn worker_excerpt(run: &Value) -> Option<String> {
    worker_text(run).map(|value| units(value, 1200))
}

pub fn worker_excerpt_json(run: &Value) -> Option<Box<serde_json::value::RawValue>> {
    worker_text(run).map(|value| {
        serde_json::value::RawValue::from_string(super::session::json_slice(value, 1200))
            .expect("JSON string escaping produces a valid raw value")
    })
}

pub(super) fn worker_snapshot(id: &str, run: &Value) -> String {
    let mut fields = vec![format!("\"runId\":{}", serde_json::to_string(id).unwrap())];
    for key in ["status", "cancelRequested", "finishedAt"] {
        if let Some(value) = run.get(key) {
            fields.push(format!("\"{key}\":{value}"));
        }
    }
    let excerpt = worker_excerpt_json(run);
    fields.push(format!(
        "\"untrustedAssistantExcerpt\":{}",
        excerpt.as_ref().map(|value| value.get()).unwrap_or("null")
    ));
    format!("{{{}}}", fields.join(","))
}
pub(super) fn canonical_choice(selected: &str, value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    if object.keys().any(|key| {
        ![
            "connectionId",
            "driverId",
            "modelId",
            "harnessId",
            "harnessConnectionId",
            "options",
        ]
        .contains(&key.as_str())
    }) {
        return None;
    }
    if !(1..=128).contains(&utf16_len(text(value, "connectionId")))
        || !(1..=256).contains(&utf16_len(text(value, "modelId")))
        || value["driverId"] != "anthropic-cli"
        || value["harnessId"] != "claude-code"
        || value.get("harnessConnectionId").is_some()
        || value.get("options").is_some_and(|value| !value.is_object())
    {
        return None;
    }
    let (prefix, model) = trimmed(selected).split_once(':')?;
    if !["anthropic-cli", "claude-cli", "claude"]
        .contains(&trimmed(prefix).to_ascii_lowercase().as_str())
        || model.is_empty()
        || model != text(value, "modelId")
    {
        return None;
    }
    let mut choice = json!({"connectionId":value["connectionId"],"driverId":value["driverId"],"modelId":value["modelId"],"harnessId":value["harnessId"]});
    if let Some(options) = value.get("options") {
        choice["options"] = options.clone();
    }
    Some(choice)
}

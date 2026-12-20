//! Claim, admit deferred control, and publish one terminal reply.
use super::admission::{bound_run, owned, terminal_decision};
use super::policy::plan_response;
use super::session::{reply, update};
use super::util::*;
use super::{Host, Outcome};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
pub(super) fn complete<H: Host>(
    host: &mut H,
    input: &Value,
    cancelled: &AtomicBool,
) -> Outcome<Value> {
    let session = owned(host, text(input, "sessionId"))?;
    if has(&session, "closed") {
        return Err(fail("voice_dialogue_session_closed", 409));
    }
    let turn = session["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|turn| turn["utteranceId"] == input["utteranceId"])
        .cloned()
        .ok_or_else(|| fail("voice_dialogue_utterance_missing", 404))?;
    if turn["completionState"] == "pending" {
        return Err(fail("voice_dialogue_delivery_indeterminate", 409));
    }
    if turn["completionState"] == "done" {
        if turn["completionRunId"] != input["runId"] {
            return Err(fail("voice_dialogue_completion_conflict", 409));
        }
        return Ok(reply(&session, &turn));
    }
    let (run, events) = bound_run(
        host,
        text(input, "runId"),
        &session,
        text(&session, "conversationId"),
    )?;
    let decision = terminal_decision(&run, &events, text(&turn, "prompt"))?;
    let reply_id = host.new_uuid();
    let claimed = update(host, text(&session, "id"), |host, current| {
        let mut current = current.ok_or_else(|| fail("voice_dialogue_session_mismatch", 409))?;
        if has(&current, "closed")
            || cancelled.load(Ordering::Relaxed)
            || current["tenantId"] != session["tenantId"]
            || current["userId"] != session["userId"]
        {
            return Err(fail("voice_dialogue_session_mismatch", 409));
        }
        let mut turns = current["turns"].as_array().unwrap().clone();
        let index = turns
            .iter()
            .position(|turn| turn["utteranceId"] == input["utteranceId"])
            .ok_or_else(|| fail("voice_dialogue_completion_conflict", 409))?;
        if has(&turns[index], "completionState") {
            return Err(fail("voice_dialogue_completion_conflict", 409));
        }
        let current_turn = turns[index].clone();
        if current_turn["prompt"] != turn["prompt"]
            || current_turn["text"] != turn["text"]
            || current_turn["targetRunId"] != turn["targetRunId"]
        {
            return Err(fail("voice_dialogue_utterance_conflict", 409));
        }
        let mut plan = plan_response(
            &decision,
            text(&current_turn, "text"),
            current.get("pendingCancel"),
            current_turn["targetRunId"].as_str(),
            host.now_ms(),
        );
        if plan["action"] != "none" && turns.last().unwrap()["utteranceId"] != input["utteranceId"]
        {
            plan = json!({"action":"none","reply":"I didn't change the worker because a newer voice turn arrived."});
        }
        turns[index]["completionState"] = json!("pending");
        turns[index]["completionRunId"] = input["runId"].clone();
        turns[index]["replyId"] = json!(reply_id);
        if plan["action"] == "cancel" {
            drop_field(&mut current, "pendingCancel");
        }
        current["turns"] = json!(turns);
        Ok((current, (plan, current_turn)))
    })?;
    let action = text(&claimed.0, "action").to_owned();
    let mut answer = text(&claimed.0, "reply").to_owned();
    let mut follow = None;
    let mut pending = None;
    if action == "confirm_cancel" {
        let expires = chrono::DateTime::from_timestamp_millis(host.now_ms() + 30000)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        pending = Some(json!({"targetRunId":turn["targetRunId"],"expiresAt":expires}));
    } else if action == "submit" {
        follow = Some(json!({"kind":"submit","text":claimed.1["text"]}));
    } else if action == "steer" || action == "cancel" {
        let mut accepted = false;
        if let Some(target) = claimed.1["targetRunId"]
            .as_str()
            .filter(|value| !value.is_empty())
        {
            let ticket = host.preload_control(
                &action,
                target,
                text(&claimed.1, "text"),
                text(&claimed.1, "utteranceId"),
                cancelled,
            )?;
            accepted = update(host, text(&session, "id"), |host, current| {
                let current = current.ok_or_else(|| fail("voice_dialogue_session_missing", 404))?;
                let pending_turn = current["turns"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|turn| turn["utteranceId"] == input["utteranceId"])
                    .cloned()
                    .unwrap_or(Value::Null);
                if has(&current, "closed")
                    || cancelled.load(Ordering::Relaxed)
                    || current["turns"]
                        .as_array()
                        .unwrap()
                        .last()
                        .and_then(|turn| turn.get("utteranceId"))
                        != input.get("utteranceId")
                    || pending_turn["completionState"] != "pending"
                    || pending_turn["replyId"] != reply_id
                    || pending_turn["completionRunId"] != input["runId"]
                {
                    return Ok((current, false));
                }
                let (main, _) = bound_run(
                    host,
                    target,
                    &current,
                    text(&current, "parentConversationId"),
                )?;
                if has(&main, "finishedAt") || has(&main, "cancelRequested") {
                    return Ok((current, false));
                }
                let accepted = host.dispatch_control(ticket)?;
                Ok((current, accepted))
            })?;
        }
        answer = if action == "cancel" {
            if accepted {
                "The work has stopped."
            } else {
                "I couldn't confirm that the work stopped."
            }
        } else if accepted {
            "I sent that update to the worker."
        } else {
            "I couldn't confirm that the worker received the update."
        }
        .into();
    }
    let completed = update(host, text(&session, "id"), |_, current| {
        let mut current = current.ok_or_else(|| fail("voice_dialogue_session_missing", 404))?;
        let mut turns = current["turns"].as_array().unwrap().clone();
        let index = turns
            .iter()
            .position(|item| item["utteranceId"] == turn["utteranceId"])
            .ok_or_else(|| fail("voice_dialogue_completion_conflict", 409))?;
        if turns[index]["replyId"] != reply_id || turns[index]["completionState"] != "pending" {
            return Err(fail("voice_dialogue_completion_conflict", 409));
        }
        let latest = turns.last().unwrap()["utteranceId"] == turn["utteranceId"];
        if action == "confirm_cancel" && !latest {
            pending = None;
            answer = "I didn't stop the work. Ask again if you still want to cancel it.".into();
        }
        if follow.is_some()
            && (has(&current, "closed") || !latest || cancelled.load(Ordering::Relaxed))
        {
            follow = None;
            answer = "I didn't start a new task because the voice session changed.".into();
        }
        turns[index]["completionState"] = json!("done");
        turns[index]["reply"] = json!(answer);
        if let Some(follow) = &follow {
            turns[index]["followUp"] = follow.clone();
        }
        let completed = turns[index].clone();
        current["turns"] = json!(turns);
        if let Some(pending) = &pending {
            current["pendingCancel"] = pending.clone();
        } else {
            drop_field(&mut current, "pendingCancel");
        }
        Ok((current, completed))
    })?;
    Ok(reply(&session, &completed))
}

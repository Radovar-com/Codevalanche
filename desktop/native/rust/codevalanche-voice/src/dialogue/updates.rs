//! Heard prefixes, worker completion updates, and session close.
use super::admission::{bound_run, owned};
use super::session::{reply, update};
use super::speech::prepare_speech_text;
use super::util::*;
use super::{Host, Outcome};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
pub(super) fn heard<H: Host>(host: &mut H, input: &Value) -> Outcome<Value> {
    let session = owned(host, text(input, "sessionId"))?;
    let sequence = integer(&input["sequence"]);
    if has(&session, "closed")
        || !uuid(text(input, "replyId"))
        || sequence.is_none_or(|value| value < 0)
        || !input["completedText"].is_string()
        || !input["interrupted"].is_boolean()
    {
        return Err(fail("voice_dialogue_heard_invalid", 400));
    }
    update(host, text(&session, "id"), |_, current| {
        let mut current = current
            .filter(|current| !has(current, "closed"))
            .ok_or_else(|| fail("voice_dialogue_session_closed", 409))?;
        let mut turns = current["turns"].as_array().unwrap().clone();
        let index = turns
            .iter()
            .position(|turn| {
                turn["replyId"] == input["replyId"] && turn["completionState"] == "done"
            })
            .ok_or_else(|| fail("voice_dialogue_reply_missing", 404))?;
        if sequence.unwrap() <= integer(&turns[index]["heardSequence"]).unwrap_or(-1) {
            return Ok((current, ()));
        }
        if !prepare_speech_text(text(&turns[index], "reply"), 1200)
            .starts_with(text(input, "completedText"))
            || !text(input, "completedText").starts_with(text(&turns[index], "heardText"))
        {
            return Err(fail("voice_dialogue_heard_not_prefix", 400));
        }
        turns[index]["heardSequence"] = input["sequence"].clone();
        turns[index]["heardText"] = input["completedText"].clone();
        turns[index]["interrupted"] = input["interrupted"].clone();
        current["turns"] = json!(turns);
        Ok((current, ()))
    })?;
    Ok(json!({"ok":true}))
}
pub(super) fn worker_update<H: Host>(host: &mut H, input: &Value) -> Outcome<Value> {
    let session = owned(host, text(input, "sessionId"))?;
    if has(&session, "closed") {
        return Err(fail("voice_dialogue_session_closed", 409));
    }
    let (run, _) = bound_run(
        host,
        text(input, "runId"),
        &session,
        text(&session, "parentConversationId"),
    )?;
    if run["status"] != "finished" || !has(&run, "finishedAt") {
        return Err(fail("voice_dialogue_worker_not_finished", 409));
    }
    let answer = run["toolCalls"]
        .as_array()
        .and_then(|calls| {
            calls.iter().rev().find(|call| {
                call["capabilityId"] == "external_agent.run" && call["status"] == "resolved"
            })
        })
        .and_then(|call| call["output"]["assistantMessage"].as_str())
        .filter(|answer| !trimmed(answer).is_empty())
        .ok_or_else(|| fail("voice_dialogue_worker_answer_missing", 422))?;
    let answer = units(&prepare_speech_text(answer, 1000), 1000);
    if answer.is_empty() {
        return Err(fail("voice_dialogue_worker_answer_missing", 422));
    }
    let utterance = format!("worker-update:{}", text(input, "runId"));
    let hex = format!(
        "{:x}",
        Sha256::digest(format!("{}\0{}", text(&session, "id"), text(input, "runId")).as_bytes())
    );
    let reply_id = format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    );
    update(host, text(&session, "id"), |_, current| {
        let mut current = current.ok_or_else(|| fail("voice_dialogue_session_mismatch", 409))?;
        if has(&current, "closed")
            || current["tenantId"] != session["tenantId"]
            || current["userId"] != session["userId"]
            || current["parentConversationId"] != session["parentConversationId"]
        {
            return Err(fail("voice_dialogue_session_mismatch", 409));
        }
        let turns = current["turns"].as_array().unwrap();
        if let Some(existing) = turns
            .iter()
            .find(|turn| turn["source"] == "worker_update" && turn["targetRunId"] == input["runId"])
        {
            return Ok((current.clone(), reply(&current, existing)));
        }
        if current["retiredUtteranceIds"]
            .as_array()
            .is_some_and(|ids| ids.contains(&json!(utterance)))
        {
            return Err(fail("voice_dialogue_worker_update_retired", 409));
        }
        let latest = turns
            .iter()
            .rev()
            .find(|turn| !has(turn, "source") && has(turn, "targetRunId"));
        if latest.and_then(|turn| turn.get("targetRunId")) != input.get("runId") {
            return Err(fail("voice_dialogue_worker_target_stale", 409));
        }
        let cut = turns.len().saturating_sub(11);
        let mut retired = current["retiredUtteranceIds"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        retired.extend(turns[..cut].iter().map(|turn| turn["utteranceId"].clone()));
        if retired.len() > 256 {
            return Err(fail("voice_dialogue_session_full", 409));
        }
        let mut turns = turns[cut..].to_vec();
        let turn = json!({"source":"worker_update","utteranceId":utterance,"text":"","prompt":"","targetRunId":input["runId"],"replyId":reply_id,"reply":answer,"completionRunId":input["runId"],"completionState":"done"});
        turns.push(turn.clone());
        current["retiredUtteranceIds"] = json!(retired);
        current["turns"] = json!(turns);
        let response = reply(&current, &turn);
        Ok((current, response))
    })
}

pub(super) fn close<H: Host>(host: &mut H, input: &Value) -> Outcome<Value> {
    let session = owned(host, text(input, "sessionId"))?;
    update(host, text(&session, "id"), |_, current| {
        let mut current = current.ok_or_else(|| fail("voice_dialogue_session_missing", 404))?;
        current["closed"] = json!(true);
        Ok((current, ()))
    })?;
    Ok(json!({"ok":true}))
}

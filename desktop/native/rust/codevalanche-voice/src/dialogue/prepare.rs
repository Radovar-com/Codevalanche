//! Prepare an idempotent utterance and its bounded, exact prompt.
use super::admission::{bound_run, canonical_choice, worker_snapshot};
use super::policy::authorize_action;
use super::session::{packet, update, validate_session};
use super::util::*;
use super::{Host, Outcome};
use serde_json::{json, Value};
pub(super) fn prepare<H: Host>(host: &mut H, input: &Value) -> Outcome<Value> {
    if !id(text(input, "workspaceId"))
        || !id(text(input, "parentConversationId"))
        || !id(text(input, "utteranceId"))
        || trimmed(text(input, "text")).is_empty()
        || utf16_len(text(input, "text")) > 2000
    {
        return Err(fail("voice_dialogue_prepare_invalid", 400));
    }
    let choice = canonical_choice(text(input, "selectedModelId"), &input["modelChoice"])
        .ok_or_else(|| fail("voice_dialogue_provider_unsupported", 409))?;
    let workspace = host.workspace(text(input, "workspaceId"))?;
    let parent = host
        .conversation(text(&workspace, "id"), text(input, "parentConversationId"))?
        .ok_or_else(|| fail("voice_dialogue_parent_missing", 404))?;
    if has(&parent, "internalVoiceParentConversationId") {
        return Err(fail("voice_dialogue_parent_missing", 404));
    }
    let session_id = if has(input, "sessionId") {
        text(input, "sessionId").to_owned()
    } else {
        host.new_uuid()
    };
    if !uuid(&session_id) {
        return Err(fail("voice_dialogue_session_invalid", 400));
    }
    let actor = host.actor();
    let existing = host.read_session(&session_id)?;
    if let Some(existing) = &existing {
        validate_session(existing, &session_id)?;
        if text(existing, "tenantId") != actor.tenant_id
            || text(existing, "userId") != actor.user_id
            || existing["workspaceId"] != workspace["id"]
            || existing["parentConversationId"] != parent["id"]
            || existing["selectedModelId"] != input["selectedModelId"]
            || existing["modelChoice"].to_string() != choice.to_string()
        {
            return Err(fail("voice_dialogue_session_mismatch", 409));
        }
        if has(existing, "closed") {
            return Err(fail("voice_dialogue_session_closed", 409));
        }
    }
    let session=existing.unwrap_or_else(||json!({"version":1,"id":session_id,"tenantId":actor.tenant_id,"userId":actor.user_id,"workspaceId":workspace["id"],"workspaceRoot":workspace["rootDir"],"parentConversationId":parent["id"],"conversationId":format!("cwv_{}",host.new_uuid()),"selectedModelId":input["selectedModelId"],"modelChoice":choice,"closed":false,"turns":[]}));
    let mut worker = json!({"status":"none"}).to_string();
    if has(input, "workerRunId") {
        let (main, _) = bound_run(
            host,
            text(input, "workerRunId"),
            &session,
            text(&parent, "id"),
        )?;
        worker = worker_snapshot(text(input, "workerRunId"), &main);
    }
    let prepared = update(host, &session_id, |host, current| {
        let mut next = current.unwrap_or(session.clone());
        if has(&next, "closed")
            || text(&next, "tenantId") != actor.tenant_id
            || text(&next, "userId") != actor.user_id
            || next["workspaceId"] != workspace["id"]
            || next["parentConversationId"] != parent["id"]
            || next["selectedModelId"] != input["selectedModelId"]
            || next["modelChoice"].to_string() != choice.to_string()
        {
            return Err(fail("voice_dialogue_session_mismatch", 409));
        }
        if let Some(found) = next["turns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|turn| turn["utteranceId"] == input["utteranceId"])
        {
            if found["text"] != input["text"]
                || has(input, "workerRunId") && found["targetRunId"] != input["workerRunId"]
            {
                return Err(fail("voice_dialogue_utterance_conflict", 409));
            }
            return Ok((next.clone(), (next.clone(), found["prompt"].clone())));
        }
        if next["retiredUtteranceIds"]
            .as_array()
            .is_some_and(|ids| ids.contains(&input["utteranceId"]))
        {
            return Err(fail("voice_dialogue_utterance_retired", 409));
        }
        let confirms = has(&next, "pendingCancel")
            && authorize_action(
                &json!("none"),
                text(input, "text"),
                next.get("pendingCancel"),
                next["pendingCancel"]["targetRunId"].as_str(),
                host.now_ms(),
            ) == "cancel";
        let target = if has(input, "workerRunId") {
            input["workerRunId"].clone()
        } else if confirms {
            next["pendingCancel"]["targetRunId"].clone()
        } else {
            Value::Null
        };
        let prompt = packet(
            &next,
            text(input, "utteranceId"),
            text(input, "text"),
            &worker,
        );
        let result_session = next.clone();
        let turns = next["turns"].as_array().unwrap();
        let cut = turns.len().saturating_sub(11);
        let mut retired = next["retiredUtteranceIds"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        retired.extend(turns[..cut].iter().map(|turn| turn["utteranceId"].clone()));
        if retired.len() > 256 {
            return Err(fail("voice_dialogue_session_full", 409));
        }
        let mut turns = turns[cut..].to_vec();
        turns.push(json!({"utteranceId":input["utteranceId"],"text":input["text"],"prompt":prompt,"targetRunId":target}));
        if !confirms {
            drop_field(&mut next, "pendingCancel");
        }
        next["retiredUtteranceIds"] = json!(retired);
        next["turns"] = json!(turns);
        Ok((next, (result_session, json!(prompt))))
    })?;
    host.create_child(&json!({"workspaceId":workspace["id"],"conversationId":prepared.0["conversationId"],"parentConversationId":parent["id"],"modelId":prepared.0["selectedModelId"]}))?;
    Ok(
        json!({"ok":true,"sessionId":session_id,"workspaceId":workspace["id"],"parentConversationId":parent["id"],"conversationId":prepared.0["conversationId"],"workspaceRoot":prepared.0["workspaceRoot"],"selectedModelId":prepared.0["selectedModelId"],"modelChoice":prepared.0["modelChoice"],"utteranceId":input["utteranceId"],"prompt":prepared.1,"displayPrompt":prepared.1}),
    )
}

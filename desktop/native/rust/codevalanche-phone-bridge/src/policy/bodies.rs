//! Body rebuilders of `desktop/bridge/policy.mjs`. Each one reads only the
//! fields it knows from the phone's JSON and builds a fresh upstream body; an
//! unknown field never travels (property 3 of the policy: no body passthrough).
//! `Err(reason)` carries the exact refusal word the Node bridge answered.

use super::contracts as c;
use super::conversations::companion_native_permission_envelope;
use super::js::{as_object, code_points, count, given, is_integer, js_trim, present, safe_integer, trimmed, utf16_len};
use super::queue_goals::build_companion_run_goal_binding;
use super::Params;
use serde_json::{json, Map, Value};

pub type Built = Result<Value, String>;

fn refuse(reason: &str) -> Built {
    Err(reason.to_owned())
}

/// The OPTIONAL exact model/account/harness binding on a run start.
pub fn build_companion_model_choice(raw: Option<&Value>) -> Result<Option<Value>, String> {
    let Some(raw) = raw.filter(|value| !value.is_null()) else { return Ok(None) };
    let Some(object) = as_object(raw) else { return Err("model_choice_invalid".into()) };
    if object.keys().any(|key| !c::COMPANION_MODEL_CHOICE_FIELDS.contains(&key.as_str())) {
        return Err("model_choice_unknown_field".into());
    }
    let connection_id = trimmed(object, "connectionId");
    if !c::connection_id(connection_id) {
        return Err("model_choice_connection_invalid".into());
    }
    let driver_id = trimmed(object, "driverId");
    if !c::driver_id(driver_id) {
        return Err("model_choice_driver_invalid".into());
    }
    let model_id = trimmed(object, "modelId");
    if !c::opaque_id(model_id) {
        return Err("model_choice_model_invalid".into());
    }
    let mut choice = Map::new();
    choice.insert("connectionId".into(), json!(connection_id));
    choice.insert("driverId".into(), json!(driver_id));
    choice.insert("modelId".into(), json!(model_id));
    if present(object, "harnessId") {
        match object.get("harnessId").and_then(Value::as_str) {
            Some(harness) if c::harness_id(harness) => {
                choice.insert("harnessId".into(), json!(harness));
            }
            _ => return Err("model_choice_harness_invalid".into()),
        }
    }
    if present(object, "harnessConnectionId") {
        let harness_connection = trimmed(object, "harnessConnectionId");
        if !c::connection_id(harness_connection) {
            return Err("model_choice_harness_connection_invalid".into());
        }
        choice.insert("harnessConnectionId".into(), json!(harness_connection));
    }
    Ok(Some(Value::Object(choice)))
}

/// ui-1141: the project a request is for. `Ok(None)` when absent, `Err` when malformed.
pub fn companion_workspace_id(value: Option<&Value>) -> Result<Option<String>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if c::workspace_id(id) => Ok(Some(id.clone())),
        _ => Err(()),
    }
}

/// Read only the contract and selected id from untrusted phone input.
fn build_companion_native_permission(raw: &Value) -> Built {
    if raw.as_object().is_none() || !c::native_permission_identity(raw) {
        return refuse("native_permission_invalid");
    }
    Ok(json!({ "contractId": raw["contractId"], "value": raw["value"] }))
}

/// The validated, internal representation of a companion run start (or resume).
pub fn build_companion_run_start_body(raw: &Value, _params: &Params) -> Built {
    let Some(raw) = as_object(raw) else { return refuse("body_not_object") };
    let workspace_root = trimmed(raw, "workspaceRoot");
    if !c::workspace_root(workspace_root) {
        return refuse("workspace_root_invalid");
    }
    let resume_run_id = trimmed(raw, "resumeRunId");
    if !resume_run_id.is_empty() {
        if !c::run_id(resume_run_id) {
            return refuse("resume_run_id_invalid");
        }
        return Ok(json!({ "workspaceRoot": workspace_root, "resumeRunId": resume_run_id }));
    }
    if given(raw, "quotaCheckpointId") {
        return refuse("quota_checkpoint_resume_retired");
    }
    let prompt = raw.get("prompt").and_then(Value::as_str).unwrap_or("");
    if js_trim(prompt).is_empty() {
        return refuse("prompt_required");
    }
    if !c::run_start_prompt(prompt) {
        return refuse("prompt_too_long");
    }
    let model_id = trimmed(raw, "modelId");
    if !c::opaque_id(model_id) {
        return refuse("model_id_invalid");
    }
    let mut body = Map::new();
    body.insert("workspaceRoot".into(), json!(workspace_root));
    body.insert("prompt".into(), json!(prompt));
    body.insert("modelId".into(), json!(model_id));
    body.insert("conversationId".into(), Value::Null);
    if present(raw, "admissionKey") {
        match raw.get("admissionKey").and_then(Value::as_str) {
            Some(key) if c::run_id(key) => {
                body.insert("admissionKey".into(), json!(key));
            }
            _ => return refuse("admission_key_invalid"),
        }
    }
    match companion_workspace_id(raw.get("workspaceId")) {
        Ok(Some(id)) => {
            body.insert("workspaceId".into(), json!(id));
        }
        Ok(None) => {}
        Err(()) => return refuse("workspace_id_invalid"),
    }
    let conversation_id = trimmed(raw, "conversationId");
    if !conversation_id.is_empty() {
        if !c::opaque_id(conversation_id) {
            return refuse("conversation_id_invalid");
        }
        body.insert("conversationId".into(), json!(conversation_id));
    }
    let effort = trimmed(raw, "reasoningEffort");
    if !effort.is_empty() {
        if !c::reasoning_effort(effort) {
            return refuse("reasoning_effort_invalid");
        }
        body.insert("reasoningEffort".into(), json!(effort));
    }
    if let Some(choice) = build_companion_model_choice(raw.get("modelChoice"))? {
        body.insert("modelChoice".into(), choice);
    }
    if given(raw, "nativePermission") {
        let permission = build_companion_native_permission(&raw["nativePermission"])?;
        body.insert("nativePermission".into(), permission);
    }
    if present(raw, "attachmentBatchId") || present(raw, "attachmentIds") {
        let batch = trimmed(raw, "attachmentBatchId");
        if !c::attachment_batch_id(batch) {
            return refuse("batch_id_invalid");
        }
        let Some(ids) = raw.get("attachmentIds").and_then(Value::as_array) else { return refuse("attachment_ids_invalid") };
        if ids.len() > c::COMPANION_ATTACHMENT_COUNT_LIMIT {
            return refuse("attachment_ids_over_limit");
        }
        let mut accepted = Vec::with_capacity(ids.len());
        for candidate in ids {
            match candidate.as_str() {
                Some(id) if c::attachment_batch_id(id) => accepted.push(json!(id)),
                _ => return refuse("attachment_id_invalid"),
            }
        }
        body.insert("attachmentBatchId".into(), json!(batch));
        body.insert("attachmentIds".into(), Value::Array(accepted));
    }
    if given(raw, "goal") {
        let conversation = body.get("conversationId").and_then(Value::as_str);
        let goal = build_companion_run_goal_binding(&raw["goal"], conversation)?;
        body.insert("goal".into(), goal);
    }
    Ok(Value::Object(body))
}

/// The desktop-protocol run START body (`POST /api/codevalanche-desktop/agent/runs`).
pub fn build_companion_protocol_run_start_body(body: &Value) -> Value {
    let mut out = Map::new();
    if let Some(key) = body.get("admissionKey").and_then(Value::as_str).filter(|key| !key.is_empty()) {
        out.insert("admissionKey".into(), json!(key));
    }
    out.insert("acceptedPrompt".into(), body.get("prompt").cloned().unwrap_or(Value::Null));
    let workspace_id = body.get("workspaceId").and_then(Value::as_str).filter(|id| !id.is_empty());
    let conversation_id = body.get("conversationId").and_then(Value::as_str).filter(|id| !id.is_empty());
    out.insert(
        "workspace".into(),
        json!({
            "id": workspace_id,
            "rootRef": format!("local:{}", body.get("workspaceRoot").and_then(Value::as_str).unwrap_or("")),
            "conversationId": conversation_id,
        }),
    );
    out.insert("goal".into(), body.get("goal").filter(|goal| !goal.is_null()).cloned().unwrap_or(Value::Null));
    if let Some(permission) = body.get("nativePermission").filter(|p| !p.is_null()) {
        out.insert("nativePermission".into(), permission.clone());
    }
    let mut engine = Map::new();
    engine.insert("selectedModelId".into(), body.get("modelId").cloned().unwrap_or(Value::Null));
    engine.insert("source".into(), json!("manual"));
    if let Some(effort) = body.get("reasoningEffort").and_then(Value::as_str).filter(|e| !e.is_empty()) {
        engine.insert("reasoningEffort".into(), json!(effort));
    }
    if let Some(choice) = body.get("modelChoice").filter(|c| !c.is_null()) {
        engine.insert("modelChoice".into(), choice.clone());
    }
    out.insert("engine".into(), Value::Object(engine));
    Value::Object(out)
}

/// The external-agent dispatch (`POST .../runs/{runId}/input`): the one door.
pub fn build_companion_external_agent_input_body(body: &Value, run_id: &str) -> Value {
    let mut tool = Map::new();
    tool.insert("workspaceRoot".into(), body.get("workspaceRoot").cloned().unwrap_or(Value::Null));
    tool.insert("selectedModelId".into(), body.get("modelId").cloned().unwrap_or(Value::Null));
    if let Some(effort) = body.get("reasoningEffort").and_then(Value::as_str).filter(|e| !e.is_empty()) {
        tool.insert("reasoningEffort".into(), json!(effort));
    }
    if let Some(choice) = body.get("modelChoice").filter(|c| !c.is_null()) {
        tool.insert("modelChoice".into(), choice.clone());
    }
    if let Some(permission) = body.get("nativePermission").filter(|p| !p.is_null()) {
        tool.insert("nativePermission".into(), companion_native_permission_envelope(permission));
    }
    tool.insert("prompt".into(), body.get("prompt").cloned().unwrap_or(Value::Null));
    tool.insert("displayPrompt".into(), body.get("prompt").cloned().unwrap_or(Value::Null));
    if let Some(batch) = body.get("attachmentBatchId").and_then(Value::as_str).filter(|b| !b.is_empty()) {
        tool.insert("attachmentBatchId".into(), json!(batch));
        tool.insert("attachmentIds".into(), body.get("attachmentIds").cloned().unwrap_or(Value::Null));
    }
    json!({
        "capabilityId": "external_agent.run",
        "providerId": "external-agent",
        "toolCallId": format!("companion_external_{run_id}"),
        "toolInput": Value::Object(tool),
    })
}

/// A companion attachment upload: the five store fields and the project id.
pub fn build_companion_attachment_body(raw: &Value, _params: &Params) -> Built {
    let Some(raw) = as_object(raw) else { return refuse("body_not_object") };
    let workspace_root = trimmed(raw, "workspaceRoot");
    if !c::workspace_root(workspace_root) {
        return refuse("workspace_root_invalid");
    }
    let batch_id = trimmed(raw, "batchId");
    if !c::attachment_batch_id(batch_id) {
        return refuse("batch_id_invalid");
    }
    let file_name = trimmed(raw, "fileName");
    if !c::attachment_file_name(file_name) {
        return refuse("file_name_invalid");
    }
    let mime_type = trimmed(raw, "mimeType");
    if !c::attachment_mime_type(mime_type) {
        return refuse("mime_type_invalid");
    }
    let content = raw.get("contentBase64").and_then(Value::as_str).unwrap_or("");
    if !c::attachment_content(content) {
        return refuse("content_required");
    }
    let project = companion_workspace_id(raw.get("workspaceId")).map_err(|()| "workspace_id_invalid".to_owned())?;
    let mut body = Map::new();
    body.insert("workspaceRoot".into(), json!(workspace_root));
    body.insert("batchId".into(), json!(batch_id));
    body.insert("fileName".into(), json!(file_name));
    body.insert("mimeType".into(), json!(mime_type));
    body.insert("contentBase64".into(), json!(content));
    if let Some(id) = project {
        body.insert("workspaceId".into(), json!(id));
    }
    Ok(Value::Object(body))
}

/// A run cancel: `{autoCancelIfSafe, reason?}`.
pub fn build_companion_run_cancel_body(raw: &Value, _params: &Params) -> Built {
    let Some(raw) = as_object(raw) else { return refuse("body_not_object") };
    let mut body = Map::new();
    body.insert("autoCancelIfSafe".into(), json!(raw.get("autoCancelIfSafe") == Some(&Value::Bool(true))));
    let reason = trimmed(raw, "reason");
    if !reason.is_empty() {
        if !c::cancel_reason(reason) {
            return refuse("cancel_reason_too_long");
        }
        body.insert("reason".into(), json!(reason));
    }
    Ok(Value::Object(body))
}

/// The path word → the grant it becomes upstream (#56).
pub fn native_approval_grant(decision: &str) -> Option<&'static str> {
    match decision {
        "allow-once" => Some("auto"),
        "allow-always" | "allow-session" => Some("batch"),
        "deny" => Some("deny"),
        _ => None,
    }
}

/// An optional `protocolVersion`: absent is fine, a FUTURE one is refused.
fn read_companion_protocol_version(raw: &Map<String, Value>) -> Result<(), String> {
    let Some(version) = raw.get("protocolVersion") else { return Ok(()) };
    if !version.is_number() || !is_integer(version) || version.as_f64().is_some_and(|v| v < 1.0) {
        return Err("protocol_version_invalid".into());
    }
    let value = version.as_f64().unwrap_or(0.0);
    if value > c::COMPANION_BRIDGE_PROTOCOL_VERSION as f64 {
        let shown = safe_integer(version).map(|v| v.to_string()).unwrap_or_else(|| super::js::to_json(version));
        return Err(format!("protocol_version_unsupported:{shown}>{}", c::COMPANION_BRIDGE_PROTOCOL_VERSION));
    }
    Ok(())
}

/// Which occurrence of the request the phone answered (B13). Malformed values drop.
fn read_companion_request_occurrence(raw: &Map<String, Value>, body: &mut Map<String, Value>) {
    if let Some(reference) = raw.get("expectedRequestEventRef").and_then(Value::as_str).filter(|r| c::opaque_id(r)) {
        body.insert("expectedRequestEventRef".into(), json!(reference));
    }
    if let Some(revision) = raw.get("expectedRequestRevision").and_then(|r| count(r, 0)) {
        body.insert("expectedRequestRevision".into(), json!(revision));
    }
}

/// A provider-native approval decision; the grant comes from the PATH only.
pub fn build_companion_native_approval_body(raw: &Value, params: &Params) -> Built {
    let Some(raw) = as_object(raw) else { return refuse("body_not_object") };
    read_companion_protocol_version(raw)?;
    let Some(grant) = params.decision.as_deref().and_then(native_approval_grant) else { return refuse("approval_decision_invalid") };
    let approval_id = trimmed(raw, "approvalId");
    if !c::approval_id(approval_id) {
        return refuse("approval_id_invalid");
    }
    let Some(scope) = raw.get("scope").and_then(Value::as_str).filter(|s| c::native_approval_scope(s)) else {
        return refuse("approval_scope_invalid");
    };
    let mut body = Map::new();
    body.insert("approvalId".into(), json!(approval_id));
    body.insert("scope".into(), json!(scope));
    body.insert("grant".into(), json!(grant));
    read_companion_request_occurrence(raw, &mut body);
    Ok(Value::Object(body))
}

/// n10 V5: an MCP form or link answer, `{action, content?}`, flat fields only.
fn build_companion_elicitation_answer(raw: &Value) -> Option<Value> {
    let raw = as_object(raw)?;
    let action = raw.get("action").and_then(Value::as_str).filter(|a| ["accept", "decline", "cancel"].contains(a))?;
    let content = match raw.get("content") {
        None | Some(Value::Null) => return Some(json!({ "action": action })),
        Some(Value::Object(content)) => content,
        Some(_) => return None,
    };
    let entries: Vec<(&String, &Value)> = content.iter().filter(|(_, value)| !value.is_null()).collect();
    if entries.len() > 20 {
        return None;
    }
    let mut kept = Map::new();
    for (name, value) in entries {
        if name.is_empty() || utf16_len(name) > 200 {
            return None;
        }
        let fits = match value {
            Value::Bool(_) => true,
            Value::Number(n) => n.as_f64().is_some_and(f64::is_finite),
            Value::String(text) => code_points(text) <= 16_000,
            _ => false,
        };
        if !fits {
            return None;
        }
        kept.insert(name.clone(), value.clone());
    }
    Some(json!({ "action": action, "content": Value::Object(kept) }))
}

/// The answer to the agent's user question (or an MCP elicitation).
pub fn build_companion_question_answer_body(raw: &Value, _params: &Params) -> Built {
    let Some(raw) = as_object(raw) else { return refuse("body_not_object") };
    let request_id = trimmed(raw, "requestId");
    if !c::approval_id(request_id) {
        return refuse("question_request_id_invalid");
    }
    if present(raw, "elicitation") {
        let elicitation = if present(raw, "answers") { None } else { build_companion_elicitation_answer(&raw["elicitation"]) };
        let Some(elicitation) = elicitation else { return refuse("elicitation_answer_invalid") };
        let mut body = Map::new();
        body.insert("requestId".into(), json!(request_id));
        body.insert("elicitation".into(), elicitation);
        read_companion_request_occurrence(raw, &mut body);
        return Ok(Value::Object(body));
    }
    let Some(raw_answers) = raw.get("answers").and_then(Value::as_object) else { return refuse("question_answers_invalid") };
    if raw_answers.is_empty() || raw_answers.len() > 16 {
        return refuse("question_answers_invalid");
    }
    let mut answers = Map::new();
    for (question_id, raw_answer) in raw_answers {
        if !c::approval_id(question_id) {
            return refuse("question_id_invalid");
        }
        let Some(raw_answer) = raw_answer.as_object() else { return refuse("question_answer_invalid") };
        let mut answer = Map::new();
        if let Some(ids) = raw_answer.get("selectedOptionIds") {
            if !c::question_selected_option_ids(ids) {
                return refuse("question_answer_invalid");
            }
            answer.insert("selectedOptionIds".into(), ids.clone());
        }
        if let Some(text) = raw_answer.get("freeText") {
            if !c::question_free_text(text) {
                return refuse("question_answer_invalid");
            }
            answer.insert("freeText".into(), text.clone());
        }
        if answer.is_empty() {
            return refuse("question_answer_invalid");
        }
        answers.insert(question_id.clone(), Value::Object(answer));
    }
    let mut body = Map::new();
    body.insert("requestId".into(), json!(request_id));
    body.insert("answers".into(), Value::Object(answers));
    read_companion_request_occurrence(raw, &mut body);
    Ok(Value::Object(body))
}

/// F12: the choice on an interrupted run, `{decision, displayPrompt?}`.
pub fn build_companion_run_recover_body(raw: &Value, _params: &Params) -> Built {
    let Some(raw) = as_object(raw) else { return refuse("body_not_object") };
    read_companion_protocol_version(raw)?;
    let Some(decision) = raw.get("decision").and_then(Value::as_str).filter(|d| c::recovery_decision(d)) else {
        return refuse("recovery_decision_invalid");
    };
    let mut body = Map::new();
    body.insert("decision".into(), json!(decision));
    if given(raw, "displayPrompt") {
        let display = trimmed(raw, "displayPrompt");
        if !c::recovery_display_prompt(display) {
            return refuse("recovery_display_prompt_invalid");
        }
        body.insert("displayPrompt".into(), json!(display));
    }
    Ok(Value::Object(body))
}

/// Voice: a probe, or one bounded transcription.
pub fn build_companion_voice_body(raw: &Value, _params: &Params) -> Built {
    let Some(raw) = as_object(raw) else { return refuse("body_not_object") };
    let preference = raw.get("preference").cloned().unwrap_or(Value::Null);
    if !c::voice_preference(&preference) {
        return refuse("voice_preference_invalid");
    }
    let Some(model_id) = raw.get("modelId").and_then(Value::as_str).filter(|m| c::opaque_id(m)) else {
        return refuse("model_id_invalid");
    };
    let action = raw.get("action").and_then(Value::as_str);
    if action == Some("probe") {
        return Ok(json!({ "action": "probe", "preference": preference, "modelId": model_id }));
    }
    let duration = raw.get("durationMs").cloned().unwrap_or(Value::Null);
    if action != Some("transcribe") || !c::voice_duration(&duration) {
        return refuse("voice_duration_invalid");
    }
    let audio = raw.get("contentBase64").cloned().unwrap_or(Value::Null);
    if !c::voice_audio(&audio) {
        return refuse("voice_audio_invalid");
    }
    Ok(json!({ "action": "transcribe", "preference": preference, "modelId": model_id, "durationMs": duration, "contentBase64": audio }))
}

/// A Steer message into the running turn.
pub fn build_companion_steer_body(raw: &Value, _params: &Params) -> Built {
    let message = raw.get("message").cloned().unwrap_or(Value::Null);
    if !raw.is_object() && !raw.is_array() || !c::steer_message(&message) {
        return refuse("steer_message_invalid");
    }
    let Some(message_id) = raw.get("messageId").and_then(Value::as_str).filter(|m| c::run_id(m)) else {
        return refuse("steer_identity_invalid");
    };
    Ok(json!({ "message": message, "messageId": message_id }))
}

/// The admission receipt the phone asks for after a start it could not confirm.
pub fn build_companion_admission_receipt_body(raw: &Value, _params: &Params) -> Built {
    let invalid = || refuse("admission_scope_invalid");
    let Some(raw) = raw.as_object() else { return invalid() };
    let Some(key) = raw.get("admissionKey").and_then(Value::as_str).filter(|k| c::run_id(k)) else { return invalid() };
    let Some(root) = raw.get("workspaceRoot").and_then(Value::as_str) else { return invalid() };
    if !c::workspace_root(js_trim(root)) {
        return invalid();
    }
    let conversation = match raw.get("conversationId") {
        Some(Value::Null) => Value::Null,
        Some(Value::String(id)) if c::opaque_id(id) => json!(id),
        _ => return invalid(),
    };
    let Ok(project) = companion_workspace_id(raw.get("workspaceId")) else { return invalid() };
    let mut body = Map::new();
    body.insert("admissionKey".into(), json!(key));
    body.insert("workspaceRoot".into(), json!(root));
    body.insert("conversationId".into(), conversation);
    if let Some(id) = project {
        body.insert("workspaceId".into(), json!(id));
    }
    Ok(Value::Object(body))
}

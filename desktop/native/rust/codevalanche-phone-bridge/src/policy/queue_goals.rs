//! #91: the phone's prompt queue, queued Steer and goals
//! (`desktop/bridge/policy-queue-goals.mjs`). Every route relays to the same
//! authority the desktop composer calls; bodies are rebuilt from whitelisted
//! fields and the dispatcher intents have no spelling a phone can send.

use super::contracts as c;
use super::conversations::{conversation_segment, workspace_segment};
use super::js::{as_object, charset, count, encode_component, encode_query, json_byte_len, utf16_len, Query};
use super::Params;
use serde_json::{json, Map, Value};

/// A prompt-carrying body (run start, Steer, queued prompt).
pub const COMPANION_PROMPT_BODY_BYTES: usize = 512 * 1024;
/// #117: a queued prompt carries two texts of up to 80 000 characters each.
pub const COMPANION_QUEUE_INTENT_BODY_BYTES: usize = 2 * COMPANION_PROMPT_BODY_BYTES + 128 * 1024;
/// The desktop authority's own byte bound for a queued payload.
const QUEUE_PAYLOAD_MAX_BYTES: usize = 131_072 + 2 * 6 * 80_000;
const GOAL_OBJECTIVE_MAX: usize = 4000;

fn refuse(reason: &str) -> Result<Value, String> {
    Err(reason.to_owned())
}

/// `^pqg_[a-f0-9-]{1,92}$`
pub fn queue_generation(value: &str) -> bool {
    value.strip_prefix("pqg_").is_some_and(|rest| charset(rest, 1, 92, |ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch) || ch == '-'))
}
/// `^pqr_[A-Za-z0-9_-]{1,92}$`
fn queue_row_id(value: &str) -> bool {
    value.strip_prefix("pqr_").is_some_and(|rest| charset(rest, 1, 92, |ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
}
/// `^[A-Za-z0-9:_.-]{1,200}$`
fn opaque_key(value: &str) -> bool {
    charset(value, 1, 200, |ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '_' | '.' | '-'))
}
/// `^goal_[A-Za-z0-9-]{1,115}$`
fn goal_id(value: &str) -> bool {
    value.strip_prefix("goal_").is_some_and(|rest| charset(rest, 1, 115, |ch| ch.is_ascii_alphanumeric() || ch == '-'))
}
/// `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$`
fn iso_instant(value: &str) -> bool {
    let bytes = value.as_bytes();
    let digits = |range: std::ops::Range<usize>| bytes.get(range).is_some_and(|b| b.iter().all(u8::is_ascii_digit));
    if bytes.len() < 20 || !digits(0..4) || bytes.get(4) != Some(&b'-') || !digits(5..7) || bytes.get(7) != Some(&b'-') || !digits(8..10)
        || bytes.get(10) != Some(&b'T') || !digits(11..13) || bytes.get(13) != Some(&b':') || !digits(14..16)
        || bytes.get(16) != Some(&b':') || !digits(17..19)
    {
        return false;
    }
    match &bytes[19..] {
        [b'Z'] => true,
        [b'.', fraction @ .., b'Z'] => (1..=9).contains(&fraction.len()) && fraction.iter().all(u8::is_ascii_digit),
        _ => false,
    }
}
/// `^[A-Za-z0-9_.-]{1,200}$`
fn delivery_identity(value: &str) -> bool {
    charset(value, 1, 200, |ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
}

fn is_text(value: Option<&Value>, max: usize) -> Option<&str> {
    value.and_then(Value::as_str).filter(|text| (1..=max).contains(&utf16_len(text)))
}

const USER_QUEUE_INTENTS: [&str; 9] = ["enqueue", "edit", "remove", "move", "promote", "retry", "clear", "pause", "resume"];

const QUEUE_PAYLOAD_FIELDS: [&str; 19] = [
    "queuePayloadVersion", "nativePermission", "id", "conversationId", "body", "references", "displayBody",
    "createdAt", "workspaceRevision", "attachments", "modelId", "modelChoice", "reasoningEffort", "nativeParameter",
    "executionContext", "nativeParameterBindingKey", "mode", "attachmentBatchId", "replaceRunId",
];

fn rebuild_queue_payload(raw: Option<&Value>) -> Option<Value> {
    let raw = raw.and_then(as_object)?;
    let body = raw.get("body").cloned().unwrap_or(Value::Null);
    if !c::prompt_queue_body(&body) || raw.get("displayBody").is_some_and(|display| !c::prompt_queue_display_body(display)) {
        return None;
    }
    let mut payload = Map::new();
    for field in QUEUE_PAYLOAD_FIELDS {
        if let Some(value) = raw.get(field) {
            payload.insert(field.into(), value.clone());
        }
    }
    let payload = Value::Object(payload);
    (json_byte_len(&payload) <= QUEUE_PAYLOAD_MAX_BYTES).then_some(payload)
}

pub fn build_companion_prompt_queue_intent_body(raw: &Value, _params: &Params) -> Result<Value, String> {
    let Some(raw) = as_object(raw) else { return refuse("queue_intent_invalid") };
    let Some(kind) = raw.get("kind").and_then(Value::as_str).filter(|k| USER_QUEUE_INTENTS.contains(k)) else {
        return refuse("queue_intent_invalid");
    };
    let conversation = raw.get("conversationId").and_then(Value::as_str).filter(|id| conversation_segment(id));
    let generation = raw.get("expectedGeneration").and_then(Value::as_str).filter(|g| queue_generation(g));
    let sequence = raw.get("expectedSequence").and_then(|s| count(s, 0));
    let key = raw.get("idempotencyKey").and_then(Value::as_str).filter(|k| opaque_key(k));
    let (Some(conversation), Some(generation), Some(sequence), Some(key)) = (conversation, generation, sequence, key) else {
        return refuse("queue_intent_identity_invalid");
    };
    let mut body = Map::new();
    body.insert("kind".into(), json!(kind));
    body.insert("conversationId".into(), json!(conversation));
    body.insert("expectedGeneration".into(), json!(generation));
    body.insert("expectedSequence".into(), json!(sequence));
    body.insert("idempotencyKey".into(), json!(key));
    if !["enqueue", "clear", "pause", "resume"].contains(&kind) {
        let Some(row) = raw.get("rowId").and_then(Value::as_str).filter(|r| queue_row_id(r)) else { return refuse("queue_row_id_invalid") };
        body.insert("rowId".into(), json!(row));
    }
    if kind == "enqueue" {
        let Some(priority) = raw.get("priority").and_then(Value::as_str).filter(|p| *p == "back" || *p == "front") else {
            return refuse("queue_priority_invalid");
        };
        body.insert("priority".into(), json!(priority));
    }
    if kind == "edit" {
        let Some(revision) = raw.get("expectedRowRevision").and_then(|r| count(r, 1)) else { return refuse("queue_row_revision_invalid") };
        body.insert("expectedRowRevision".into(), json!(revision));
    }
    if kind == "enqueue" || kind == "edit" {
        let Some(payload) = rebuild_queue_payload(raw.get("payload")) else { return refuse("queue_payload_invalid") };
        body.insert("payload".into(), payload);
    }
    if kind == "move" {
        let Some(index) = raw.get("targetIndex").and_then(|i| count(i, 0)) else { return refuse("queue_target_index_invalid") };
        body.insert("targetIndex".into(), json!(index));
    }
    Ok(Value::Object(body))
}

const QUEUED_STEER_ACTIONS: [&str; 4] = ["steer", "reconcile", "resend", "discard"];

pub fn build_companion_queued_steer_body(raw: &Value, params: &Params) -> Result<Value, String> {
    let Some(raw) = as_object(raw) else { return refuse("queued_steer_action_invalid") };
    let Some(action) = raw.get("action").and_then(Value::as_str).filter(|a| QUEUED_STEER_ACTIONS.contains(a)) else {
        return refuse("queued_steer_action_invalid");
    };
    let needs_delivery = action == "steer";
    let needs_run = needs_delivery || action == "resend";
    let conversation = raw.get("conversationId").and_then(Value::as_str).filter(|id| conversation_segment(id));
    let row = raw.get("rowId").and_then(Value::as_str).filter(|r| queue_row_id(r));
    let (Some(conversation), Some(row)) = (conversation, row) else { return refuse("queued_steer_identity_invalid") };
    let mut body = Map::new();
    body.insert("action".into(), json!(action));
    body.insert("workspaceId".into(), json!(params.workspace_id));
    body.insert("conversationId".into(), json!(conversation));
    body.insert("rowId".into(), json!(row));
    for field in ["runId", "promptId", "deliveryId"] {
        let required = if field == "runId" { needs_run } else { needs_delivery };
        if raw.get(field).is_none() && !required {
            continue;
        }
        let Some(value) = raw.get(field).and_then(Value::as_str).filter(|v| delivery_identity(v)) else {
            return refuse("queued_steer_identity_invalid");
        };
        body.insert(field.into(), json!(value));
    }
    Ok(Value::Object(body))
}

pub fn build_companion_goal_action_body(raw: &Value, _params: &Params) -> Result<Value, String> {
    let Some(raw) = as_object(raw) else { return refuse("goal_action_invalid") };
    let Some(action) = raw.get("action").and_then(Value::as_str) else { return refuse("goal_action_invalid") };
    let run_id = raw.get("runId");
    let optional_run_id = || run_id.is_none() || run_id.and_then(Value::as_str).is_some_and(c::run_id);
    let goal = raw.get("goalId").and_then(Value::as_str).filter(|g| goal_id(g));
    match action {
        "set_goal" => {
            let Some(objective) = is_text(raw.get("objective"), GOAL_OBJECTIVE_MAX).filter(|o| !super::js::js_trim(o).is_empty()) else {
                return refuse("goal_objective_invalid");
            };
            let mut body = json!({ "action": "set_goal", "objective": objective });
            if raw.contains_key("goalId") || raw.contains_key("expectedControlRevision") {
                let revision = raw.get("expectedControlRevision").and_then(|r| count(r, 0));
                let (Some(goal), Some(revision)) = (goal, revision) else { return refuse("goal_action_invalid") };
                body["goalId"] = json!(goal);
                body["expectedControlRevision"] = json!(revision);
            }
            Ok(body)
        }
        "attach_run" => {
            let Some(run) = run_id.and_then(Value::as_str).filter(|r| c::run_id(r)) else { return refuse("goal_action_invalid") };
            if raw.get("goalId").is_some() && goal.is_none() {
                return refuse("goal_action_invalid");
            }
            let mut body = Map::new();
            body.insert("action".into(), json!("attach_run"));
            body.insert("runId".into(), json!(run));
            if let Some(goal) = goal {
                body.insert("goalId".into(), json!(goal));
            }
            Ok(Value::Object(body))
        }
        "refresh_evidence" => {
            if !optional_run_id() {
                return refuse("goal_action_invalid");
            }
            let mut body = Map::new();
            body.insert("action".into(), json!("refresh_evidence"));
            if let Some(run) = run_id.and_then(Value::as_str).filter(|r| !r.is_empty()) {
                body.insert("runId".into(), json!(run));
            }
            Ok(Value::Object(body))
        }
        "complete_goal" => {
            let expected = raw.get("expectedUpdatedAt").and_then(Value::as_str).filter(|at| iso_instant(at));
            let attested = ["objectiveAchieved", "noRequiredWorkRemaining", "evidenceReviewed"].iter().all(|f| raw.get(*f) == Some(&Value::Bool(true)));
            let summary = is_text(raw.get("summary"), 1000);
            let (Some(goal), Some(expected), true, Some(summary)) = (goal, expected, attested, summary) else { return refuse("goal_action_invalid") };
            Ok(json!({
                "action": "complete_goal", "goalId": goal, "expectedUpdatedAt": expected,
                "objectiveAchieved": true, "noRequiredWorkRemaining": true, "evidenceReviewed": true, "summary": summary,
            }))
        }
        "pause_goal" | "resume_goal" | "stop_goal" => {
            let revision = raw.get("expectedControlRevision").and_then(|r| count(r, 0));
            let intent = raw.get("intentId").and_then(Value::as_str).filter(|i| opaque_key(i) && i.len() <= 120);
            let reason_ok = raw.get("reason").is_none_or(|r| r.as_str().is_some_and(|text| utf16_len(text) <= 1000));
            let (Some(goal), Some(revision), Some(intent), true, true) = (goal, revision, intent, reason_ok, optional_run_id()) else {
                return refuse("goal_action_invalid");
            };
            let mut body = Map::new();
            body.insert("action".into(), json!(action));
            body.insert("goalId".into(), json!(goal));
            body.insert("expectedControlRevision".into(), json!(revision));
            body.insert("intentId".into(), json!(intent));
            if let Some(reason) = raw.get("reason") {
                body.insert("reason".into(), reason.clone());
            }
            if let Some(run) = run_id {
                body.insert("runId".into(), run.clone());
            }
            Ok(Value::Object(body))
        }
        _ => refuse("goal_action_invalid"),
    }
}

/// A run start's goal binding; it names the conversation the run joins.
pub fn build_companion_run_goal_binding(raw: &Value, conversation_id: Option<&str>) -> Result<Value, String> {
    let object = as_object(raw);
    let id = object.and_then(|o| o.get("id")).and_then(Value::as_str).filter(|id| goal_id(id));
    let objective = is_text(object.and_then(|o| o.get("objective")), GOAL_OBJECTIVE_MAX).filter(|o| !super::js::js_trim(o).is_empty());
    let (Some(id), Some(objective)) = (id, objective) else { return refuse("goal_invalid") };
    let Some(conversation) = conversation_id.filter(|c| conversation_segment(c)) else { return refuse("goal_conversation_required") };
    Ok(json!({ "id": id, "objective": objective, "conversationId": conversation, "statusAtStart": "active", "evidencePolicyVersion": 1 }))
}

pub fn read_companion_prompt_queue_query(search: &Query) -> Result<String, String> {
    let conversation = search.get("conversationId").unwrap_or("");
    let generation = search.get("observedGeneration");
    if !conversation_segment(conversation) || generation.is_some_and(|g| !queue_generation(g)) {
        return Err("queue_query_invalid".into());
    }
    let mut pairs = vec![("conversationId", conversation)];
    if let Some(generation) = generation.filter(|g| !g.is_empty()) {
        pairs.push(("observedGeneration", generation));
    }
    Ok(encode_query(pairs))
}

pub fn workspace_path(params: &Params) -> String {
    format!("/api/codevalanche/workspaces/{}", encode_component(params.workspace_id.as_deref().unwrap_or("")))
}

/// `companion/workspaces/{id}/<tail...>` with exactly `length` segments.
pub fn match_workspace(segments: &[&str], length: usize, tail: &[Option<&str>]) -> Option<Params> {
    if segments.len() != length || segments.first() != Some(&"companion") || segments.get(1) != Some(&"workspaces") {
        return None;
    }
    let workspace = *segments.get(2)?;
    if !workspace_segment(workspace) {
        return None;
    }
    for (index, word) in tail.iter().enumerate() {
        if let Some(word) = word {
            if segments.get(3 + index) != Some(word) {
                return None;
            }
        }
    }
    Some(Params { workspace_id: Some(workspace.to_owned()), ..Params::default() })
}

pub fn match_conversation(segments: &[&str], tail: &[&str]) -> Option<Params> {
    let mut words: Vec<Option<&str>> = vec![Some("conversations"), None];
    words.extend(tail.iter().map(|w| Some(*w)));
    let mut params = match_workspace(segments, 5 + tail.len(), &words)?;
    let conversation = *segments.get(4)?;
    if !conversation_segment(conversation) {
        return None;
    }
    params.conversation_id = Some(conversation.to_owned());
    Some(params)
}

fn upstream_workspace_rest(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/api/codevalanche/workspaces/")?;
    let (workspace, rest) = rest.split_once('/')?;
    workspace_segment(workspace).then_some(rest)
}

fn is_goals_upstream(path: &str) -> bool {
    upstream_workspace_rest(path)
        .and_then(|rest| rest.strip_prefix("conversations/"))
        .and_then(|rest| rest.strip_suffix("/goals"))
        .is_some_and(conversation_segment)
}

/// Closed upstream READ set for these routes.
pub fn is_queue_goal_upstream_read_allowed(upstream_path: &str) -> bool {
    if is_goals_upstream(upstream_path) {
        return true;
    }
    let Some(query) = upstream_workspace_rest(upstream_path).and_then(|rest| rest.strip_prefix("prompt-queue?conversationId=")) else {
        return false;
    };
    let (conversation, generation) = match query.split_once("&observedGeneration=") {
        Some((conversation, generation)) => (conversation, Some(generation)),
        None => (query, None),
    };
    conversation_segment(conversation) && generation.is_none_or(queue_generation)
}

/// Closed upstream WRITE set for these routes.
pub fn is_queue_goal_upstream_write_allowed(upstream_path: &str) -> bool {
    upstream_path == "/api/codevalanche-desktop/agent/queued-steer"
        || is_goals_upstream(upstream_path)
        || upstream_workspace_rest(upstream_path) == Some("prompt-queue")
}

#[test]
fn goal_edit_preconditions_reach_the_owner_as_a_pair() {
    let params = Params::default();
    let relay = |body: Value| build_companion_goal_action_body(&body, &params);
    let initial = json!({"action":"set_goal","objective":"Start"});
    assert_eq!(relay(initial.clone()).unwrap(), initial);
    let edit = json!({"action":"set_goal","objective":"Change","goalId":"goal_a","expectedControlRevision":4});
    assert_eq!(relay(edit.clone()).unwrap(), edit);
    for input in [
        json!({"action":"set_goal","objective":"Change","goalId":"goal_a"}),
        json!({"action":"set_goal","objective":"Change","expectedControlRevision":4}),
        json!({"action":"set_goal","objective":"Change","goalId":"goal_a","expectedControlRevision":-1}),
    ] {
        assert_eq!(relay(input).unwrap_err(), "goal_action_invalid");
    }
}

//! FN-3's handoff history reader: the port of Node `readAcceptedHistory`
//! (`app/api/codevalanche-desktop/agent/_conversationHandoff.ts`) and of
//! `withAcceptedMaterialMessages`, `readNativeSessionIdentity` and
//! `hasFullContinuationSourceCoverage`. It reads only durable records (FN-4's
//! exact conversation rows and each run's clean verified journal) and answers
//! the history JSON the native plan materializes (`native_plans_context`):
//! `{ messages, completeHistory, nativeWindows, materialIssues?, windowTokens,
//! estimatedWindow, windowSource? }`, or `None` where Node answers `null`.
use super::{handoff_delivery, handoff_facts, handoff_materials, handoff_paths, handoff_sources::HandoffSources, handoff_steer, handoff_window};
use crate::{
    kernel,
    projection::{array, js_trim, text},
    AgentResult,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

const EXTERNAL: &str = "external_agent.run";
/// `CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD`.
pub const FINGERPRINT_FIELD: &str = "codevalanche_session_fingerprint";

/// The run's identity (`HandoffIdentity`) and the tenant the accepted-material
/// and steer readers bind to (`getCurrentCodevalancheWorkspaceTenantContext`,
/// `getActiveSessionContext().claims`).
#[derive(Clone, Debug)]
pub struct HistoryIdentity {
    pub workspace_id: String,
    pub conversation_id: String,
    pub workspace_root_ref: String,
    pub actor_id: String,
    pub current_run_id: Option<String>,
    pub tenant_id: String,
    pub user_id: String,
}

/// `isCodevalancheConversationHandoffSessionKey`.
pub fn is_session_key(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}
/// `isCodevalancheRedactedNativeSessionId`: `/\[[^\]]*redacted[^\]]*\]/iu`.
pub fn is_redacted(value: &str) -> bool {
    let mut rest = value;
    while let Some(open) = rest.find('[') {
        let after = &rest[open + 1..];
        let Some(close) = after.find(']') else { return false };
        if after[..close].to_lowercase().contains("redacted") {
            return true;
        }
        rest = after;
    }
    false
}
/// `readCodevalancheConversationHandoffSessionKey`.
pub fn read_session_key(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|s| !js_trim(s).is_empty() && !is_redacted(s))
        .map(super::claude_sessions::session_key)
}

/// JS `\s` (WhiteSpace and LineTerminator, as `String.prototype.trim`).
fn js_space(c: char) -> bool {
    js_trim(c.encode_utf8(&mut [0; 4])).is_empty()
}
fn tail<'a>(prompt: &'a str, open: &str, close: &str) -> Option<Option<String>> {
    let (has_open, has_close) = (prompt.contains(open), prompt.contains(close));
    if !has_open && !has_close {
        return None;
    }
    if !has_open || !has_close {
        return Some(None);
    }
    let open_at = prompt.rfind(open).unwrap();
    let Some(close_at) = prompt[open_at + open.len()..].find(close).map(|i| i + open_at + open.len()) else {
        return Some(None);
    };
    let mut rest = &prompt[close_at + close.len()..];
    for lead in [
        "Use the compacted context above as prior conversation state for this run.",
        "Continue from the current user request below.",
    ] {
        let trimmed = rest.trim_start_matches(js_space);
        if trimmed.len() >= lead.len() && trimmed.is_char_boundary(lead.len()) && trimmed[..lead.len()].eq_ignore_ascii_case(lead) {
            rest = trimmed[lead.len()..].trim_start_matches(js_space);
        }
    }
    let trimmed = rest.trim_start_matches(js_space);
    if let Some(after) = trimmed.strip_prefix("---") {
        rest = after.trim_start_matches(js_space);
    }
    let rest = js_trim(rest);
    let wrapped = [
        "<codevalanche_typed_memory>",
        "</codevalanche_typed_memory>",
        "<codevalanche_compacted_context>",
        "</codevalanche_compacted_context>",
    ];
    if rest.is_empty() || wrapped.iter().any(|w| rest.contains(w)) {
        return Some(None);
    }
    Some(Some(rest.into()))
}
/// `projectCodevalancheVisiblePrompt({ displayPrompt, prompt })` (no fallback):
/// like it, the person's words without the hidden hands-free instruction. This
/// copy had kept it (12 Nov 2026): a voice turn's words went into the next
/// turns' "[Earlier conversation history]" with the whole instruction, once per
/// turn, for every later turn.
pub fn visible_prompt(display: Option<&str>, prompt: Option<&str>) -> Option<String> {
    let words = visible_prompt_with_instruction(display, prompt)?;
    let words = crate::workspace::queue_coalesce::strip_voice(&words);
    let words = js_trim(&words);
    (!words.is_empty()).then(|| words.to_owned())
}
fn visible_prompt_with_instruction(display: Option<&str>, prompt: Option<&str>) -> Option<String> {
    if let Some(display) = display.map(js_trim).filter(|s| !s.is_empty()) {
        return Some(display.into());
    }
    let prompt = prompt.map(js_trim).filter(|s| !s.is_empty())?;
    for (open, close) in [
        ("<codevalanche_typed_memory>", "</codevalanche_typed_memory>"),
        ("<codevalanche_compacted_context>", "</codevalanche_compacted_context>"),
    ] {
        if let Some(found) = tail(prompt, open, close) {
            return found;
        }
    }
    let compacted = regex::Regex::new(r"(?i)##\s+Context compacted|Use the compacted context above as prior conversation state").unwrap();
    if compacted.is_match(prompt) || regex::Regex::new(r"(?i)^Conversation so far\b").unwrap().is_match(prompt) {
        return None;
    }
    Some(prompt.into())
}

/// `hasCanonicalCodevalancheDesktopRunMessageProvenance`.
pub fn canonical(row: &Value) -> bool {
    let run = text(&row["runId"]);
    let provenance = &row["runtimeProvenance"];
    !run.is_empty()
        && text(&row["id"]) == format!("desktop-run-{}:{run}", text(&row["role"]))
        && provenance["v"] == 1
        && provenance["kind"] == "codevalanche_desktop_agent_run"
        && provenance["runId"] == row["runId"]
        && provenance["role"] == row["role"]
}

/// `readNativeSessionIdentity`: a key, a redaction placeholder, or nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionIdentity {
    Key(String),
    Redacted(String),
}
pub fn read_session_identity(calls: &[Value], evidence: &[Value]) -> Option<SessionIdentity> {
    session_from(calls.iter(), evidence.iter())
}
fn session_from<'a>(
    calls: impl DoubleEndedIterator<Item = &'a Value>,
    evidence: impl Iterator<Item = &'a Value>,
) -> Option<SessionIdentity> {
    let mut redacted: Option<String> = None;
    let mut read = |value: &Value| {
        if let Some(s) = value.as_str().filter(|s| is_redacted(s)) {
            redacted.get_or_insert_with(|| s.into());
        }
        read_session_key(value)
    };
    for call in calls.rev() {
        let output = &call["output"];
        let key = read(&output["providerSession"]["sessionId"])
            .or_else(|| read(&output["codex"]["threadId"]))
            .or_else(|| read(&output["sessionId"]))
            .or_else(|| read(&output["threadId"]));
        if let Some(key) = key {
            return Some(SessionIdentity::Key(key));
        }
    }
    for item in evidence {
        if item["kind"] != "stream_json" {
            continue;
        }
        let Ok(frame) = serde_json::from_str::<Value>(text(&item["content"])) else { continue };
        if !frame.is_object() {
            continue;
        }
        let parent = &frame["parent_tool_use_id"];
        let parent_falsy = parent.is_null() || parent == false || parent == "" || parent == 0;
        if frame["type"] == "system" && frame["subtype"] == "init" && parent_falsy {
            let fingerprint = &frame[FINGERPRINT_FIELD];
            let key = if is_session_key(fingerprint) {
                fingerprint.as_str().map(str::to_owned)
            } else {
                read(&frame["session_id"])
            };
            if let Some(key) = key {
                return Some(SessionIdentity::Key(key));
            }
        }
        if frame["eventType"] == "thread/started" {
            let raw = &frame["raw"];
            let id = if raw["thread"]["id"].is_null() { &raw["threadId"] } else { &raw["thread"]["id"] };
            if let Some(key) = read(id) {
                return Some(SessionIdentity::Key(key));
            }
        }
    }
    redacted.map(SessionIdentity::Redacted)
}

/// One run's facts (`metadata` in the incumbent).
#[derive(Clone, Debug)]
pub struct RunMeta {
    pub destination: Value,
    pub actor_matches: bool,
    pub native_accepted: bool,
    /// The external call ended without completing.
    pub native_cut_short: bool,
    pub local_body_limit: Option<String>,
    pub native_session_key: Option<String>,
    pub redacted_session_id: Option<String>,
    pub delivery: Option<Value>,
    pub has_requested_attachments: bool,
    pub native_steer_evidence: Vec<String>,
    pub changed_paths: Vec<String>,
    pub accepted_prompt: Option<String>,
    pub user_created_at: String,
    pub assistant_created_at: String,
}

fn js_or<'a>(values: impl IntoIterator<Item = &'a Value>) -> Value {
    for value in values {
        if crate::projection::truthy(value) {
            return value.clone();
        }
    }
    Value::Null
}
fn str_of(value: &Value) -> Option<&str> {
    value.as_str()
}

/// The accepted prompt of the run (`acceptedPrompt`).
fn accepted_prompt(state: &Value, native_input: &Value, has_attachments: bool) -> Option<String> {
    let queued = &state["workspace"]["queueRequest"]["displayPrompt"];
    let companion = &native_input["companionSourcePrompt"];
    let attachment_only = has_attachments
        && companion.as_str().is_some_and(|s| js_trim(s).is_empty())
        && queued.as_str().is_none_or(|s| js_trim(s).is_empty());
    if attachment_only {
        return Some(String::new());
    }
    visible_prompt(str_of(queued), None).or_else(|| {
        let display = str_of(companion).or_else(|| str_of(&native_input["displayPrompt"]));
        let prompt = str_of(&native_input["prompt"]).or_else(|| str_of(&native_input["goal"]));
        visible_prompt(display, prompt)
    })
}

/// `/name` opens a harness command. A first word with a second slash is a file
/// path (or a `//` comment), and the message is ordinary conversation.
pub(crate) fn is_command(prompt: &str) -> bool {
    let word = prompt.trim_start_matches(js_space).split(js_space).next().unwrap_or("");
    word.strip_prefix('/').is_some_and(|name| !name.is_empty() && !name.contains('/'))
}

/// The per-run block of `readAcceptedHistory` over a clean verified journal.
fn run_meta<'a>(
    identity: &HistoryIdentity,
    events: &'a [Value],
    need_steer: bool,
) -> AgentResult<Option<(RunMeta, kernel::WireProjection, &'a Value)>> {
    let Some(start) = events.iter().find(|e| e["kind"] == "run.started").map(|e| &e["payload"]) else {
        return Ok(None);
    };
    let choice = &start["engine"]["modelChoice"];
    if start["workspace"]["id"] != identity.workspace_id.as_str()
        || start["workspace"]["conversationId"] != identity.conversation_id.as_str()
        || start["workspace"]["rootRef"] != identity.workspace_root_ref.as_str()
        || !crate::projection::truthy(&choice["harnessId"])
    {
        return Ok(None);
    }
    let actor_matches = start["actor"]["id"] == identity.actor_id.as_str();
    // The wire replay keeps strings Node reads (lone surrogates) that the
    // plain replay refuses.
    let projection = kernel::replay_for_wire(events)?;
    let state = projection.logic_view();
    let calls = array(&state["toolCalls"]);
    let evidence = array(&state["evidence"]);
    // A verified run can also contain unrelated tools. A valid-looking
    // receipt or thread in their output cannot establish delivery.
    let native_calls = || calls.iter().filter(|c| c["capabilityId"] == EXTERNAL);
    let native_evidence = || evidence.iter().filter(|item| {
        item["capabilityId"] == EXTERNAL && item["toolCallId"].is_string()
            && native_calls().any(|c| c["toolCallId"] == item["toolCallId"] && c["providerId"] == item["providerId"])
    });
    let native_input = native_calls().next_back().map(|c| &c["input"]).unwrap_or(&Value::Null);
    let has_requested_attachments = native_input["attachmentIds"]
        .as_array()
        .is_some_and(|ids| !ids.is_empty() && ids.iter().all(|id| id.as_str().is_some_and(|s| !s.is_empty())));
    let accepted_prompt = accepted_prompt(state, native_input, has_requested_attachments);
    let delivery = native_calls()
        .find_map(|c| handoff_delivery::normalize_delivery(&c["output"]["conversationHandoffDelivery"]))
        .or_else(|| {
            native_evidence()
                .rev()
                .filter(|item| item["kind"] == "artifact")
                .filter_map(|item| serde_json::from_str::<Value>(text(&item["content"])).ok())
                .find_map(|value| handoff_delivery::normalize_delivery(&value))
        });
    let session = match &delivery {
        Some(receipt) => Some(SessionIdentity::Key(text(&receipt["nativeSessionId"]).into())),
        None => session_from(native_calls(), native_evidence()),
    };
    let (native_session_key, redacted_session_id) = match session {
        Some(SessionIdentity::Key(key)) => (Some(key), None),
        Some(SessionIdentity::Redacted(id)) => (None, Some(id)),
        None => (None, None),
    };
    let native_accepted = !is_command(accepted_prompt.as_deref().unwrap_or(""))
        && (delivery.is_some() || native_calls().any(|c| c["status"] == "resolved"));
    // Stopped, failed or interrupted: no receipt, yet the chat shows the
    // request and the partial answer, so a session without them needs both.
    let native_cut_short = !native_accepted
        && !is_command(accepted_prompt.as_deref().unwrap_or(""))
        && native_calls().next_back().is_some_and(|c| c["status"] == "failed" || c["status"] == "needs_verification");
    let native_steer_evidence = if need_steer && actor_matches {
        native_evidence()
            .filter(|item| item["kind"] == "artifact")
            .map(|item| text(&item["content"]).to_owned())
            .collect()
    } else {
        Vec::new()
    };
    let root = identity.workspace_root_ref.strip_prefix("local:").unwrap_or(&identity.workspace_root_ref);
    let first_ts = events.first().map(|e| e["ts"].clone()).unwrap_or(Value::Null);
    let last_ts = events.last().map(|e| e["ts"].clone()).unwrap_or(Value::Null);
    let destination = json!({"harnessId":choice["harnessId"],"connectionId":choice["connectionId"],"driverId":choice["driverId"]});
    let meta = RunMeta {
        destination,
        actor_matches,
        native_accepted,
        native_cut_short,
        local_body_limit: (native_cut_short
            && choice["driverId"] == crate::provider_routes::engine::DRIVER_ID
            && state["status"] == "failed"
            && state["failedReason"] == crate::provider_routes::engine::BODY_LIMIT
            && native_calls().next_back().is_some_and(|c| c["error"]["code"] == state["failedReason"]))
            .then(|| choice["modelId"].as_str().filter(|id| !id.is_empty()).map(str::to_owned)).flatten(),
        native_session_key,
        redacted_session_id,
        delivery,
        has_requested_attachments,
        native_steer_evidence,
        changed_paths: handoff_paths::changed_paths(state, root),
        accepted_prompt,
        // A queued message joins the conversation when its turn starts. Its
        // typing time can precede a receipt that never covered it.
        user_created_at: text(&js_or([&state["workspace"]["queueRequest"]["submittedAt"], &state["startedAt"], &first_ts]))
            .max(text(&js_or([&state["startedAt"], &first_ts])))
            .into(),
        assistant_created_at: text(&js_or([&state["finishedAt"], &last_ts])).into(),
    };
    Ok(Some((meta, projection, choice)))
}

/// Node's message object with `undefined` fields left out.
fn message(fields: Vec<(&str, Value)>) -> Value {
    let mut object = Map::new();
    for (key, value) in fields {
        object.insert(key.into(), value);
    }
    Value::Object(object)
}
fn opt(value: &Option<String>) -> Value {
    value.as_ref().map_or(Value::Null, |v| json!(v))
}

/// A message of an imported chat. No run here produced it, so no session here
/// has seen it: it crosses once, as text from elsewhere. Every other row
/// without a run stays out.
fn imported_message(row: &Value) -> Option<Value> {
    let id = text(&row["id"]);
    let imported = id.starts_with("imported-") || id.starts_with("conversation-transfer:");
    if !imported || !text(&row["runId"]).is_empty() || text(&row["body"]).is_empty() {
        return None;
    }
    Some(json!({"id":id,"role":row["role"],"body":row["body"],"createdAt":row["createdAt"],
        "destination":{"harnessId":"imported","connectionId":"imported","driverId":"imported"},
        "nativeAccepted":true,"changedPaths":[]}))
}

/// The conversation's order is the one its messages were saved in. A run keeps the times of the
/// clock it ran under; when that clock was set back, the saved message is dated later.
fn date_as_saved(rows: &[Value], messages: &mut [Value]) {
    let mut saved = BTreeMap::<(&str, &str), &str>::new();
    for row in rows {
        let (role, at) = (text(&row["role"]), text(&row["createdAt"]));
        for name in [text(&row["runId"]), text(&row["id"])].into_iter().filter(|name| !name.is_empty()) {
            let latest = saved.entry((role, name)).or_insert(at);
            *latest = at.max(*latest);
        }
    }
    for message in messages {
        let role = text(&message["role"]);
        let at = if message["source"] == "steer" { saved.get(&(role, text(&message["id"]))) }
            else { saved.get(&(role, text(&message["runId"]))) };
        if let Some(at) = at.filter(|at| **at > text(&message["createdAt"])) {
            message["createdAt"] = json!(at);
        }
    }
}

/// `hasFullContinuationSourceCoverage`.
pub fn full_coverage(rows: &[Value], metadata: &BTreeMap<String, RunMeta>, projected: &[Value], current_run_id: Option<&str>) -> bool {
    let steers = projected
        .iter()
        .filter(|m| m["source"] == "steer" && m["nativeAccepted"] == true)
        .map(|m| (text(&m["id"]).to_owned(), m["body"].clone()))
        .collect::<BTreeMap<_, _>>();
    rows.iter().all(|row| {
        let role = text(&row["role"]);
        if role != "user" && role != "assistant" {
            return true;
        }
        let run = text(&row["runId"]);
        if current_run_id.is_some_and(|current| !current.is_empty() && row["runId"] == current) {
            return true;
        }
        let id = text(&row["id"]);
        if run.is_empty() && role == "user" && !id.is_empty() && steers.get(id).is_some_and(|body| *body == row["body"]) {
            return true;
        }
        let Some(source) = (!run.is_empty()).then(|| metadata.get(run)).flatten() else {
            return false;
        };
        if !source.actor_matches {
            return true;
        }
        if role == "assistant" {
            return canonical(row);
        }
        source.accepted_prompt.as_ref().is_some_and(|p| !p.is_empty() || source.has_requested_attachments)
    })
}

/// What the reader needs beyond the durable sources.
pub struct HistoryInputs<'a> {
    pub identity: &'a HistoryIdentity,
    /// `{ harnessId, connectionId, driverId }` of the run being planned.
    pub destination: &'a Value,
    /// `${driverId}:${modelId}`.
    pub selected_model_id: &'a str,
    /// The accepted-material manifest proof (`createCodevalancheAcceptedAttachmentManifestProof`).
    pub verify_manifest: &'a dyn Fn(&Value) -> bool,
    /// The steer receipts' signed store (`readCodevalancheSteerHistoryReceiptPage`).
    pub steer: Option<&'a dyn handoff_steer::SteerReceipts>,
    /// The window resolver's own sources (`resolveHandoffWindow`).
    pub window: &'a handoff_window::WindowSources,
}

/// `readAcceptedHistory` followed by `withAcceptedMaterialMessages`, the
/// material issues of other runs and `resolveHandoffWindow`. `Ok(None)` is
/// Node's `null` (the conversation is not readable).
pub fn read(input: &HistoryInputs<'_>, sources: &dyn HandoffSources) -> AgentResult<Option<Value>> {
    let identity = input.identity;
    if sources.conversation()?.is_none() {
        return Ok(None);
    }
    let mut rows = sources.messages()?;
    // Only the two public roles are conversation text. Never consult another
    // conversation's journal, even if a stale row aliases a valid run here.
    let mut scoped = true;
    rows.retain(|row| {
        if !matches!(text(&row["role"]), "user" | "assistant") {
            return false;
        }
        let matches = row["conversationId"] == identity.conversation_id.as_str()
            && row.get("workspaceId").is_none_or(|id| id == identity.workspace_id.as_str());
        scoped &= matches;
        matches && identity.current_run_id.as_deref().is_none_or(|id| row["runId"] != id)
    });
    let Some(root) = sources.journal_root() else {
        return Ok(Some(finish(input, json!({"messages":[]}), None)));
    };
    // The material reader already deduplicates these IDs in encounter order.
    let run_ids = rows.iter().filter_map(|row| row["runId"].as_str().filter(|id| !id.is_empty()));
    let window_is_native = handoff_window::observes_model(input.destination);
    let window_label = handoff_window::window_label(input.destination);
    let mut observed: Option<(String, u64)> = None;
    let mut native_windows = Vec::new();
    let mut metadata = BTreeMap::new();
    let mut order = Vec::new();
    // Read each verified run once. Text, session coverage and attachments
    // must describe the same snapshot, without caching entire journals.
    let need_steer = root.join("steer-receipts-v1").exists();
    // A run that ended is read once; its facts answer the next reads.
    let mut facts = handoff_facts::Reading::new(input, sources, need_steer);
    let mut read_run = |run_id: &str| {
        use super::handoff_sources::RunLog;
        if let Some((meta, window)) = facts.kept(run_id) {
            if let Some((window, tokens)) = window {
                native_windows.push(window);
                if window_is_native {
                    handoff_window::observe(&mut observed, &meta.assistant_created_at, tokens);
                }
            }
            if need_steer && meta.actor_matches {
                order.push(run_id.to_owned());
            }
            metadata.insert(run_id.to_owned(), meta);
            // Nothing for the material reader: `facts.finish` adds the kept ones.
            return Ok(RunLog::Missing);
        }
        let log = sources.run_log(run_id)?;
        let RunLog::Clean(events) = &log else { return Ok(log) };
        if events.iter().any(|event| event["runId"] != run_id) {
            return Ok(RunLog::Unverified { has_events: true });
        }
        let Some((meta, projection, choice)) = run_meta(identity, events, need_steer)? else { return Ok(log) };
        let mut found_window = None;
        if meta.actor_matches
            && meta.native_accepted
            && meta.native_session_key.is_some()
            && ["harnessId", "connectionId", "driverId"].iter().all(|k| meta.destination[k] == input.destination[k])
        {
            let at = &meta.assistant_created_at;
            if let Some((window, tokens)) = handoff_window::run_window(
                projection.logic_view(),
                choice,
                input.destination,
                input.selected_model_id,
                meta.native_session_key.as_deref().unwrap_or(""),
                at,
                window_label,
            ) {
                found_window = Some((window.clone(), tokens));
                native_windows.push(window);
                if window_is_native {
                    handoff_window::observe(&mut observed, at, tokens);
                }
            }
        }
        if need_steer && meta.actor_matches {
            order.push(run_id.to_owned());
        }
        facts.found(run_id, events, &meta, found_window);
        metadata.insert(run_id.to_owned(), meta);
        Ok(log)
    };
    let materials = handoff_materials::read_with(
        &handoff_materials::MaterialIdentity {
            tenant_id: identity.tenant_id.clone(),
            user_id: identity.user_id.clone(),
            workspace_id: identity.workspace_id.clone(),
            conversation_id: identity.conversation_id.clone(),
            workspace_root_ref: identity.workspace_root_ref.clone(),
        },
        sources.conversation()?.is_some(),
        run_ids,
        &mut read_run,
        input.verify_manifest,
    )?;
    let materials = facts.finish(materials);
    let mut messages = Vec::new();
    for row in &rows {
        if let Some(imported) = imported_message(row) {
            messages.push(imported);
            continue;
        }
        let Some(meta) = row["runId"].as_str().and_then(|run| metadata.get(run)) else { continue };
        if !meta.actor_matches {
            continue;
        }
        let role = text(&row["role"]);
        if role == "assistant" && !canonical(row) {
            continue;
        }
        let run = text(&row["runId"]);
        let body = if role == "user" { meta.accepted_prompt.as_deref() } else { row["body"].as_str() };
        if role == "user" && meta.has_requested_attachments {
            messages.push(message(vec![
                ("id", json!(format!("desktop-run-materials:{run}"))),
                ("runId", json!(run)),
                ("role", json!("user")),
                ("body", json!("")),
                ("source", json!("material")),
                ("materialIssue", json!("accepted_material_manifest_missing")),
                ("createdAt", json!(meta.user_created_at)),
                ("destination", meta.destination.clone()),
                ("nativeAccepted", json!(meta.native_accepted)),
                ("nativeSessionKey", opt(&meta.native_session_key)),
                ("nativeSessionId", opt(&meta.redacted_session_id)),
            ]));
        }
        let empty = body.is_none_or(str::is_empty);
        if empty && !(role == "user" && meta.has_requested_attachments && meta.delivery.is_some()) {
            continue;
        }
        let mut fields = vec![
            ("id", json!(format!("desktop-run-{role}:{run}"))),
            ("runId", json!(run)),
            ("role", row["role"].clone()),
            ("body", json!(body.unwrap_or_default())),
        ];
        if empty {
            fields.push(("source", json!("dispatch")));
        }
        fields.extend([
            ("createdAt", json!(if role == "user" { &meta.user_created_at } else { &meta.assistant_created_at })),
            ("destination", meta.destination.clone()),
            ("nativeAccepted", json!(meta.native_accepted)),
            ("nativeSessionKey", opt(&meta.native_session_key)),
            ("nativeSessionId", opt(&meta.redacted_session_id)),
        ]);
        if meta.native_cut_short {
            fields.push(("nativeCutShort", json!(true)));
        }
        if let Some(delivery) = &meta.delivery {
            fields.push(("delivery", delivery.clone()));
        }
        fields.push(("changedPaths", if role == "assistant" { json!(meta.changed_paths) } else { json!([]) }));
        messages.push(message(fields));
    }
    if need_steer {
        let steer = input.steer.ok_or_else(|| crate::AgentError::new(500, "steer_signed_journal_required", "steer_signed_journal_required"))?;
        let runs = order
            .iter()
            .map(|run| {
                let meta = metadata.get_mut(run).ok_or_else(|| {
                    crate::AgentError::new(500, "run_metadata_missing", "run_metadata_missing")
                })?;
                Ok((
                    run.clone(),
                    handoff_steer::RunMeta {
                        destination: meta.destination.clone(),
                        native_steer_evidence: std::mem::take(&mut meta.native_steer_evidence),
                        native_session_key: meta.native_session_key.clone(),
                        redacted_session_id: meta.redacted_session_id.clone(),
                    },
                ))
            })
            .collect::<AgentResult<Vec<_>>>()?;
        messages.extend(handoff_steer::steer_messages(
            steer,
            &handoff_steer::SteerOwner {
                tenant_id: identity.tenant_id.clone(),
                user_id: identity.user_id.clone(),
                workspace_id: identity.workspace_id.clone(),
                conversation_id: identity.conversation_id.clone(),
            },
            &runs,
        )?);
    }
    let complete = scoped && full_coverage(&rows, &metadata, &messages, identity.current_run_id.as_deref());
    let mut history = json!({"completeHistory":complete});
    // Only the latest ordinary turn on this route can disqualify its session.
    // Read the verified failure, never a sentence in the transcript or input.
    if input.destination["driverId"] == crate::provider_routes::engine::DRIVER_ID {
        let last = metadata.iter()
            .filter(|(_, meta)| meta.actor_matches && meta.destination == *input.destination
                && (meta.native_accepted || meta.native_cut_short))
            .max_by(|(_, a), (_, b)| a.user_created_at.cmp(&b.user_created_at)
                .then_with(|| a.assistant_created_at.cmp(&b.assistant_created_at)));
        if let Some((id, meta)) = last.filter(|(_, meta)| meta.local_body_limit.as_deref().is_some_and(|id|
            input.selected_model_id == format!("{}:{id}", crate::provider_routes::engine::DRIVER_ID))) {
            history["localBodyLimit"] = json!({"runId":id, "destination":meta.destination,
                "modelId":meta.local_body_limit, "nativeSessionKey":meta.native_session_key});
        }
    }
    date_as_saved(&rows, &mut messages);
    history["messages"] = Value::Array(messages);
    history["nativeWindows"] = Value::Array(native_windows);
    history["acceptedMaterials"] = materials;
    if sources.conversation()?.is_none() {
        return Ok(None);
    }
    with_material_messages(&mut history);
    Ok(Some(finish(input, history, observed.map(|(_, tokens)| tokens))))
}

/// The plan fields Node binds after reading: the other runs' material issues
/// and the destination window (`resolveHandoffWindow`).
fn finish(input: &HistoryInputs<'_>, mut history: Value, observed: Option<u64>) -> Value {
    let current = input.identity.current_run_id.as_deref().unwrap_or("");
    let issues = array(&history["acceptedMaterials"]["issues"])
        .iter()
        .filter(|issue| issue["runId"] != current)
        .cloned()
        .collect::<Vec<_>>();
    if !issues.is_empty() {
        history["materialIssues"] = json!(issues);
    }
    let window = handoff_window::resolve(input.window, input.selected_model_id, input.destination, observed);
    history["windowTokens"] = json!(window.window_tokens);
    history["estimatedWindow"] = json!(window.estimated);
    if window.harness_default {
        history["windowSource"] = json!("harness_default");
    }
    if let Some(object) = history.as_object_mut() {
        object.remove("acceptedMaterials");
    }
    history
}

/// `withAcceptedMaterialMessages`.
fn with_material_messages(history: &mut Value) {
    if array(&history["acceptedMaterials"]["records"]).is_empty() {
        return;
    }
    let Value::Array(mut messages) = history["messages"].take() else { return };
    let records = array(&history["acceptedMaterials"]["records"]);
    let verified = records.iter().map(|r| text(&r["snapshot"]["scope"]["runId"])).collect::<BTreeSet<_>>();
    // Preserve the original session binding until all verified rows have
    // been projected. Index once, without cloning any conversation bodies.
    let mut by_run = BTreeMap::<&str, Vec<&Value>>::new();
    for message in &messages {
        let run = text(&message["runId"]);
        if message["source"] != "steer" && verified.contains(run) {
            by_run.entry(run).or_default().push(message);
        }
    }
    let mut added = Vec::with_capacity(records.len());
    let mut seen = BTreeSet::new();
    for record in records {
        let scope = &record["snapshot"]["scope"];
        let run = text(&scope["runId"]);
        let id = format!("desktop-run-accepted-material:{run}:{}", text(&record["toolCallId"]));
        if !seen.insert(id.clone()) {
            continue;
        }
        let run_rows = by_run.get(run).map(Vec::as_slice).unwrap_or_default();
        let ordered = run_rows
            .iter()
            .filter(|m| m["role"] == "user")
            .chain(run_rows.iter().filter(|m| m["role"] != "user"))
            .collect::<Vec<_>>();
        let session = ordered
            .iter()
            .find(|m| crate::projection::truthy(&m["nativeSessionKey"]))
            .or_else(|| ordered.iter().find(|m| crate::projection::truthy(&m["nativeSessionId"])));
        let text_crosses = run_rows.iter().any(|m| m["role"] == "user" && m["source"] != "material" && m["body"] != "");
        let body = if text_crosses {
            String::new()
        } else {
            visible_prompt(None, record["canonicalPrompt"].as_str()).unwrap_or_default()
        };
        let pick = |field: &str| session.map(|m| m[field].clone()).filter(|v| !v.is_null()).unwrap_or(Value::Null);
        added.push(json!({
            "id": id, "runId": run, "role": "user", "source": "material", "body": body,
            "createdAt": run_rows.iter().filter(|m| m["role"] == "user").map(|m| text(&m["createdAt"]))
                .fold(text(&record["acceptedAt"]), |last, at| last.max(at)),
            "destination": {"harnessId":scope["harnessId"],"connectionId":scope["connectionId"],"driverId":scope["driverId"]},
            "nativeAccepted": true, "nativeSessionKey": pick("nativeSessionKey"), "nativeSessionId": pick("nativeSessionId"),
            "acceptedMaterial": {"toolCallId":record["toolCallId"],"snapshotDigest":record["snapshot"]["digest"],"source":scope,"attachments":record["snapshot"]["attachments"]}
        }));
    }
    messages.retain(|m| m["materialIssue"] != "accepted_material_manifest_missing" || !verified.contains(text(&m["runId"])));
    messages.extend(added);
    history["messages"] = Value::Array(messages);
}

#[cfg(test)]
#[path = "handoff_history_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "handoff_run_head_tests.rs"]
mod run_head_tests;

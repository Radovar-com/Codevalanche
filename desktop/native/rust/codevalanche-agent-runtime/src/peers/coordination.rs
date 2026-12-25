//! The coordination ledger (`workspaceAgentConversationCoordination.ts`):
//! `.creator/agent-conversation-coordination.json` in the workspace's
//! metadata root, a bounded JSON ledger of the messages agents sent each
//! other. The reducers are pure over the document; [`deliver`] and
//! [`read_inbox`] run them under the incumbent ledger's lock
//! (`workspace::ledger::update`).
use super::text::js_trim;
use crate::workspace::ledger;
use codevalanche_projects::{fs::json_stringify, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub const LEDGER: &str = ".creator/agent-conversation-coordination.json";
/// The ledger's `max`.
pub const MAX_ENTRIES: usize = 500;
/// `MAX_PENDING_NATIVE_PEER_MESSAGES`.
pub const MAX_PENDING: usize = 200;
/// `AGENT_COORDINATION_SENT_ENTRY_PREFIX`.
pub const SENT_PREFIX: &str = "agent-coordination:sent:";

/// `normalizeConversationId`: trimmed; a blank id names no chat (there is no General).
pub fn normalize_conversation(id: &str) -> String {
    js_trim(id).into()
}

/// `buildCoordinationEntryId`. `publication` is the caller's `publicationId`
/// as given: `None` leaves the key out (undefined), `Some(Value::Null)` is null.
pub fn entry_id(workspace_id: &str, from_run_id: &str, publication: Option<&Value>, index: usize, from: &str, to: &str, body: &str) -> String {
    let named = publication.and_then(Value::as_str).map(js_trim).filter(|p| !p.is_empty());
    let identity = match named {
        Some(publication) => json!({"workspaceId":workspace_id,"publicationId":publication,"index":index,"fromConversationId":from,"toConversationId":to,"body":body}),
        None => {
            let mut o = Map::new();
            o.insert("workspaceId".into(), json!(workspace_id));
            o.insert("fromRunId".into(), json!(from_run_id));
            if let Some(p) = publication {
                o.insert("publicationId".into(), p.clone());
            }
            o.insert("index".into(), json!(index));
            o.insert("fromConversationId".into(), json!(from));
            o.insert("toConversationId".into(), json!(to));
            o.insert("body".into(), json!(body));
            Value::Object(o)
        }
    };
    let digest = format!("{:x}", Sha256::digest(json_stringify(&identity, false).as_bytes()));
    format!("cacc_{}", &digest[..32])
}

fn state(entry: &Value) -> &str {
    entry["runtimeDelivery"]["state"].as_str().unwrap_or("")
}
fn unsettled(entry: &Value) -> bool {
    matches!(state(entry), "pending" | "uncertain")
}

/// Its words are in the recipient's own prompt queue ([`handed_over`]), so the
/// ledger is no longer the only place that has them.
fn queued(entry: &Value) -> bool {
    entry["runtimeDelivery"]["via"] == "native_input"
}

/// `retainAgentCoordinationMessages`: unacknowledged native messages are
/// kept; new work is refused rather than lost. One the recipient's queue has
/// is kept as history: 200 answered messages refused every later one.
pub fn retain(entries: Vec<Value>, max: usize) -> ProjectsResult<Vec<Value>> {
    let pending: Vec<&Value> = entries.iter().filter(|e| unsettled(e) && !queued(e)).collect();
    if pending.len() > max.min(MAX_PENDING) {
        return Err(ProjectsError::new(500, "coordination_pending_capacity", "coordination_pending_capacity"));
    }
    let slots = max - pending.len();
    let history: Vec<&Value> = entries.iter().filter(|e| !unsettled(e) || queued(e)).collect();
    let history = if slots > 0 { &history[history.len().saturating_sub(slots)..] } else { &[][..] };
    let kept: std::collections::HashSet<&str> =
        history.iter().chain(pending.iter()).filter_map(|e| e["id"].as_str()).collect();
    Ok(entries.iter().filter(|e| e["id"].as_str().is_some_and(|id| kept.contains(id))).cloned().collect())
}

/// `AgentConversationCoordinationEntrySchema.parse`: its keys in schema
/// order, `fromDriverRunId` defaulted to null, unknown keys dropped.
pub fn shape_entry(entry: &Value) -> Value {
    let mut o = Map::new();
    for key in ["id", "workspaceId", "fromConversationId", "toConversationId", "fromRunId"] {
        o.insert(key.into(), entry[key].clone());
    }
    o.insert("fromDriverRunId".into(), entry.get("fromDriverRunId").cloned().unwrap_or(Value::Null));
    for key in ["modelId", "body", "createdAt", "deliveredAt"] {
        o.insert(key.into(), entry[key].clone());
    }
    if let Some(d) = entry.get("runtimeDelivery").filter(|d| d.is_object()) {
        o.insert("runtimeDelivery".into(), json!({"state":d["state"],"runId":d["runId"],"via":d["via"],"updatedAt":d["updatedAt"]}));
    }
    Value::Object(o)
}

/// The document as the ledger parses it (prefaults applied).
pub fn document(raw: Option<Value>, workspace_id: &str) -> Value {
    let raw = raw.unwrap_or(Value::Null);
    json!({
        "workspaceId": raw["workspaceId"].as_str().filter(|s| !s.is_empty()).unwrap_or(workspace_id),
        "messages": raw["messages"].as_array().cloned().unwrap_or_default().iter().map(shape_entry).collect::<Vec<_>>(),
        "publications": raw.get("publications").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
        "harnessOperations": raw.get("harnessOperations").filter(|v| v.is_object()).cloned().unwrap_or(json!({"version":1,"operations":[]})),
    })
}

/// The ledger's write: dedup by id (the last copy wins its place at the end),
/// retention, schema order, then the document `build`.
pub fn write_entries(previous: &Value, workspace_id: &str, entries: Vec<Value>) -> ProjectsResult<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut by_id: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for entry in entries {
        let id = entry["id"].as_str().unwrap_or("").to_owned();
        if let Some(at) = order.iter().position(|k| *k == id) {
            order.remove(at);
        }
        order.push(id.clone());
        by_id.insert(id, shape_entry(&entry));
    }
    let deduped: Vec<Value> = order.into_iter().filter_map(|id| by_id.remove(&id)).collect();
    let retained = retain(deduped, MAX_ENTRIES)?;
    Ok(json!({
        "workspaceId": if workspace_id.is_empty() { previous["workspaceId"].clone() } else { json!(workspace_id) },
        "messages": retained,
        "publications": previous["publications"].clone(),
        "harnessOperations": previous["harnessOperations"].clone(),
    }))
}

/// One message to deliver (`AgentConversationCoordinationDraft`).
#[derive(Clone, Debug)]
pub struct Draft {
    pub to: String,
    pub body: String,
}
/// `deliverAgentConversationCoordinationMessages`' input.
#[derive(Clone, Debug)]
pub struct Delivery {
    pub workspace_id: String,
    pub from_conversation_id: String,
    pub from_run_id: String,
    pub from_driver_run_id: Option<String>,
    pub model_id: String,
    pub messages: Vec<Draft>,
    pub publication_id: Option<Value>,
    pub native_delivery: bool,
    pub sender_line: bool,
}

/// A conversation as delivery sees it (`listWorkspaceConversations`, archived excluded).
#[derive(Clone, Debug)]
pub struct Conversation {
    pub id: String,
    pub title: String,
}

/// The entries one delivery adds (self and unknown targets skipped), all at `now`.
pub fn plan(input: &Delivery, conversations: &[Conversation], now: &str) -> ProjectsResult<Vec<Value>> {
    let from = normalize_conversation(&input.from_conversation_id);
    let mut out = Vec::new();
    for (index, draft) in input.messages.iter().enumerate() {
        if draft.to.is_empty() || super::text::len16(&draft.to) > 160 || js_trim(&draft.body).is_empty() {
            return Err(ProjectsError::new(400, "coordination_body_required", "coordination_body_required"));
        }
        let to = normalize_conversation(&draft.to);
        if to == from || !conversations.iter().any(|c| c.id == to) {
            continue;
        }
        let mut entry = json!({
            "id": entry_id(&input.workspace_id, &input.from_run_id, input.publication_id.as_ref(), index, &from, &to, &draft.body),
            "workspaceId": input.workspace_id, "fromConversationId": from, "toConversationId": to, "fromRunId": input.from_run_id,
            "fromDriverRunId": input.from_driver_run_id.as_deref().map(js_trim).filter(|s| !s.is_empty()),
            "modelId": input.model_id, "body": draft.body, "createdAt": now, "deliveredAt": now,
        });
        if input.native_delivery {
            entry["runtimeDelivery"] = json!({"state":"pending","runId":null,"via":null,"updatedAt":now});
        }
        out.push(entry);
    }
    Ok(out)
}

/// The rows a delivered entry leaves: "From …" in the recipient's chat and,
/// with `sender_line`, "To …" in the sender's.
pub fn chat_lines(entry: &Value, conversations: &[Conversation], sender_line: bool) -> Vec<Value> {
    let title = |id: &str| {
        conversations.iter().find(|c| c.id == id).map(|c| c.title.as_str()).filter(|t| !t.is_empty()).unwrap_or("another conversation").to_owned()
    };
    let (from, to, run, body) = (text(&entry["fromConversationId"]), text(&entry["toConversationId"]), text(&entry["fromRunId"]), text(&entry["body"]));
    let row = |id: String, conversation: &str, line: String| json!({
        "id": id, "conversationId": conversation, "role": "assistant", "title": "Agent coordination message",
        "body": line, "createdAt": entry["deliveredAt"], "modelId": entry["modelId"], "runId": null,
    });
    let mut rows = vec![row(format!("agent-coordination:{}", text(&entry["id"])), to, format!("From {} ({from}), run {run}:\n\n{body}", title(from)))];
    if sender_line && conversations.iter().any(|c| c.id == from) {
        rows.push(row(format!("{SENT_PREFIX}{}", text(&entry["id"])), from, format!("To {} ({to}), run {run}:\n\n{body}", title(to))));
    }
    rows
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

/// The ledger update of a delivery: entries not already there are added.
pub fn add_entries(previous: &Value, workspace_id: &str, delivered: &[Value]) -> ProjectsResult<Value> {
    let mut entries = previous["messages"].as_array().cloned().unwrap_or_default();
    for entry in delivered {
        if !entries.iter().any(|e| e["id"] == entry["id"]) {
            entries.push(entry.clone());
        }
    }
    write_entries(previous, workspace_id, entries)
}

/// `readAgentConversationCoordinationInbox`'s selection: pending then
/// uncertain (oldest first), then the last 30 settled, 30 at most; the
/// unsettled ones returned are acknowledged in the same write.
pub fn inbox_page(previous: &Value, workspace_id: &str, conversation: &str, run_id: &str, now: &str) -> ProjectsResult<(Value, Value)> {
    let conversation = normalize_conversation(conversation);
    let entries = previous["messages"].as_array().cloned().unwrap_or_default();
    let addressed: Vec<&Value> = entries.iter().filter(|e| e["toConversationId"] == conversation.as_str()).collect();
    fn oldest(mut list: Vec<&Value>) -> Vec<&Value> {
        list.sort_by(|a, b| text(&a["createdAt"]).cmp(text(&b["createdAt"])));
        list
    }
    let pending = oldest(addressed.iter().copied().filter(|e| state(e) == "pending" && !queued(e)).collect());
    let handed = oldest(addressed.iter().copied().filter(|e| state(e) == "pending" && queued(e)).collect());
    let uncertain = oldest(addressed.iter().copied().filter(|e| state(e) == "uncertain").collect());
    let settled: Vec<&Value> = addressed.iter().copied().filter(|e| !unsettled(e)).collect();
    let history = &settled[settled.len().saturating_sub(30)..];
    let selected: Vec<&Value> = pending.into_iter().chain(uncertain).chain(handed).chain(history.iter().copied()).take(30).collect();
    let acknowledged: std::collections::HashMap<String, Value> = selected
        .iter()
        .filter(|e| unsettled(e))
        .map(|e| {
            let mut next = (*e).clone();
            next["runtimeDelivery"] = json!({"state":"accepted","runId":run_id,"via":"inbox","updatedAt":now});
            (text(&e["id"]).to_owned(), next)
        })
        .collect();
    let pick = |e: &Value| acknowledged.get(text(&e["id"])).cloned().unwrap_or_else(|| e.clone());
    let messages: Vec<Value> = selected.iter().map(|e| shape_entry(&pick(e))).collect();
    let next = write_entries(previous, workspace_id, entries.iter().map(pick).collect())?;
    Ok((next, json!({"conversationId": conversation, "messages": messages, "total": addressed.len()})))
}

/// `listAgentConversationCoordinationMessages`: every entry, oldest first.
pub fn list(ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<Value>> {
    let workspace_id = manifest["id"].as_str().unwrap_or("");
    let doc = document(ledger::read(ctx, manifest, LEDGER)?, workspace_id);
    let mut entries = doc["messages"].as_array().cloned().unwrap_or_default();
    entries.sort_by(|a, b| text(&a["createdAt"]).cmp(text(&b["createdAt"])));
    Ok(entries)
}

/// The ledger half of a delivery, under the ledger lock; returns the planned
/// entries (the caller appends their chat lines afterwards, as Node does).
pub fn deliver(ctx: &ProjectsContext, manifest: &Value, input: &Delivery, conversations: &[Conversation], now: &str) -> ProjectsResult<Vec<Value>> {
    let delivered = plan(input, conversations, now)?;
    if delivered.is_empty() {
        return Ok(delivered);
    }
    let workspace_id = manifest["id"].as_str().unwrap_or("").to_owned();
    ledger::update(ctx, manifest, LEDGER, "workspace.edit", |raw| {
        let previous = document(raw, &workspace_id);
        Ok((add_entries(&previous, &workspace_id, &delivered)?, ()))
    })?;
    Ok(delivered)
}

/// The recipient's prompt queue took this message: it stays unread in the inbox
/// (nothing says the model has seen it), without counting against the capacity.
pub fn handed_over(ctx: &ProjectsContext, manifest: &Value, message_id: &str, now: &str) -> ProjectsResult<()> {
    let waits = |e: &Value| e["id"] == message_id && state(e) == "pending" && !queued(e);
    if !list(ctx, manifest)?.iter().any(waits) {
        return Ok(());
    }
    let workspace_id = manifest["id"].as_str().unwrap_or("").to_owned();
    ledger::update(ctx, manifest, LEDGER, "workspace.edit", |raw| {
        let mut document = document(raw, &workspace_id);
        for entry in document["messages"].as_array_mut().into_iter().flatten().filter(|e| waits(e)) {
            entry["runtimeDelivery"]["via"] = json!("native_input");
            entry["runtimeDelivery"]["updatedAt"] = json!(now);
        }
        Ok((document, ()))
    })
}

/// One inbox page, selected and acknowledged in the same locked write.
pub fn read_inbox(ctx: &ProjectsContext, manifest: &Value, conversation: &str, run_id: &str, now: &str) -> ProjectsResult<Value> {
    let workspace_id = manifest["id"].as_str().unwrap_or("").to_owned();
    ledger::update(ctx, manifest, LEDGER, "workspace.edit", |raw| {
        let previous = document(raw, &workspace_id);
        inbox_page(&previous, &workspace_id, conversation, run_id, now)
    })
}

use super::ProjectionOwner;
use crate::{
    conversations,
    imports::raw::Json,
    messages::{self, AppendAuthority},
    Context, Error, Result,
};
use codevalanche_conversation_import::JsString;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    title: Option<JsString>,
    source_message_id: Option<String>,
    /// Editing a sent prompt copies only the rows before it.
    #[serde(default)]
    before_source_message: bool,
    /// A side chat ("btw", owner 2 Nov 2026), exactly as Node's
    /// `forkWorkspaceConversation`: marked so the list hides it until its
    /// first question and then shows it under its source, born with the
    /// placeholder title so that question names it.
    #[serde(default)]
    side_chat: bool,
}
/// The stored placeholder of a side chat (Node's `SIDE_CHAT_PLACEHOLDER_TITLE`).
const SIDE_CHAT_PLACEHOLDER_TITLE: &str = "Side chat";
#[derive(Serialize)]
struct Summary {
    title: JsString,
    #[serde(flatten)]
    options: IndexMap<String, Json>,
}
fn summary(raw: &str) -> Result<Summary> {
    let raw: Json = serde_json::from_str(raw)?;
    let title = raw.get("title").string().cloned().ok_or_else(|| {
        Error::new(
            500,
            "conversation_summary_invalid",
            "Conversation summary title is invalid.",
        )
    })?;
    let options = raw
        .object()
        .ok_or_else(|| {
            Error::new(
                500,
                "conversation_summary_invalid",
                "Conversation summary is invalid.",
            )
        })?
        .iter()
        .filter(|(key, _)| **key != "title")
        .map(|(key, value)| {
            String::from_utf16(key.units())
                .map(|key| (key, value.clone()))
                .map_err(|_| {
                    Error::new(
                        500,
                        "conversation_summary_invalid",
                        "Conversation summary key is invalid.",
                    )
                })
        })
        .collect::<Result<IndexMap<_, _>>>()?;
    Ok(Summary { title, options })
}
/// Rows whose id alone says who wrote them and what they belong to: the Coordinator's correction,
/// waiting or delivered, a message sent into a running turn, a message between agents. The copy
/// keeps these ids (they are unique per conversation). A run's own question and answer are
/// renumbered, because their ids are how a conversation is found to hold that run.
fn says_whose_words(id: &str) -> bool {
    super::entries::from_coordinator(id)
        || id.starts_with("desktop-run-steer:")
        || id.starts_with("agent-coordination:")
}
pub fn fork(
    ctx: &Context,
    wid: &str,
    cid: &str,
    request: &Value,
    owner: &dyn ProjectionOwner,
) -> Result<Value> {
    let raw = fork_raw(ctx, wid, cid, &serde_json::to_string(request)?, owner)?;
    serde_json::from_str(&raw).map_err(|_| {
        Error::new(
            500,
            "conversation_utf16_requires_raw_response",
            "Conversation title requires a lossless JSON response.",
        )
    })
}
pub fn fork_raw(
    ctx: &Context,
    wid: &str,
    cid: &str,
    request: &str,
    owner: &dyn ProjectionOwner,
) -> Result<String> {
    ctx.workspace(wid, "workspace.edit")?;
    let invalid_request = || Error::new(400, "", "Invalid conversation fork request.");
    let request: Request = serde_json::from_str(request).map_err(|_| invalid_request())?;
    if request
        .title
        .as_ref()
        .is_some_and(|t| t.is_empty() || t.len() > 120)
        || request
            .source_message_id
            .as_ref()
            .is_some_and(|i| i.is_empty() || i.encode_utf16().count() > 160)
    {
        return Err(invalid_request());
    }
    let cid = messages::normalize_id(cid);
    let source = conversations::raw_get(ctx, wid, &cid)?
        .ok_or_else(|| Error::new(404, "", "Conversation not found."))?;
    let source = summary(&source)?;
    let mut rows = super::entries::as_shown(messages::list(ctx, wid, &cid)?);
    if let Some(id) = request
        .source_message_id
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let id = id.strip_prefix("message:").unwrap_or(id).trim();
        let index = rows
            .iter()
            .position(|m| m.id == id)
            .ok_or_else(|| Error::new(404, "", "Source message not found."))?;
        if request.before_source_message {
            let target = &rows[index];
            if request.side_chat
                || target.role != "user"
                || target.run_id.as_deref().is_none_or(|run| {
                    run.is_empty() || target.id != format!("desktop-run-user:{run}")
                })
                || target.extra.contains_key("promptOrigin")
                || target.origin_conversation_id.is_some()
            {
                return Err(invalid_request());
            }
            rows.truncate(index);
        } else {
            rows.truncate(index + 1);
        }
    } else if request.before_source_message {
        return Err(invalid_request());
    }
    let anchor = rows.last();
    let run_id = anchor
        .and_then(|m| m.run_id.as_ref().map(JsString::from))
        .or_else(|| {
            // An empty prefix has no run. In particular it cannot inherit
            // the answer to the very question that was just excluded.
            if request.before_source_message {
                return None;
            }
            source
                .options
                .get("lastRunId")
                .and_then(Json::string)
                .cloned()
        });
    let run = owner.sources(ctx, wid, &cid).ok().and_then(|s| {
        run_id.as_ref().and_then(|id| {
            s.legacy_agent_loop_runs()
                .into_iter()
                .find(|r| r.get("id").string() == Some(id))
        })
    });
    let title = if request.side_chat {
        JsString::from(SIDE_CHAT_PLACEHOLDER_TITLE)
    } else if let Some(title) = request.title.as_ref().filter(|t| !t.is_empty()) {
        title.clone()
    } else {
        let normalized = source.title.trim();
        let normalized = if normalized.is_empty() {
            JsString::from("Conversation")
        } else {
            normalized.slice(0, 120)
        };
        let mut title = if normalized.to_lowercase().starts_with("fork:") {
            JsString::default()
        } else {
            JsString::from("Fork: ")
        };
        title.push(&normalized);
        title.trim().slice(0, 120)
    };
    let had_preference = source.options.contains_key("modelPreference");
    let source_value = Json::Object(
        source
            .options
            .into_iter()
            .map(|(key, value)| (key.into(), value))
            .collect(),
    );
    let inherit = |key: &str| {
        run.as_ref()
            .map(|r| r.get(key))
            .filter(|v| v.string().is_some_and(|s| !s.is_empty()))
            .cloned()
            .unwrap_or_else(|| source_value.get(key).clone())
    };
    let mut options = IndexMap::new();
    options.insert(
        "titleSource".into(),
        if request.side_chat {
            Json::String("default".into())
        } else if request.title.is_some_and(|t| !t.trim().is_empty()) {
            Json::String("user".into())
        } else {
            source_value.get("titleSource").clone()
        },
    );
    // `readSavedWorkspaceConversationForkPreference`: the anchor run's model
    // wins; without one the branch keeps the source's saved choice (an
    // Automatic or agent-default pick has no modelId to copy), and the ledger
    // writes its modelId mirror. RETIRED HERE: only modelId was copied, so
    // such a branch opened on the app-wide last model.
    let run_model = run
        .as_ref()
        .is_some_and(|r| r.get("modelId").string().is_some_and(|s| !s.is_empty()));
    let preference = source_value.get("modelPreference");
    let saved = serde_json::to_value(preference)
        .is_ok_and(|value| conversations::preference::saved_choice(&value));
    if !run_model && saved {
        options.insert("modelId".into(), source_value.get("modelId").clone());
        options.insert(
            "reasoningEffort".into(),
            source_value.get("reasoningEffort").clone(),
        );
        options.insert("modelPreference".into(), preference.clone());
    } else {
        options.insert("modelId".into(), inherit("modelId"));
        options.insert("reasoningEffort".into(), inherit("reasoningEffort"));
        if had_preference {
            options.insert("modelPreference".into(), Json::Null);
        }
    }
    options.insert(
        "permissionMode".into(),
        source_value.get("permissionMode").clone(),
    );
    options.insert(
        "forkedFromConversationId".into(),
        Json::String(cid.as_str().into()),
    );
    options.insert(
        "forkedFromRunId".into(),
        run_id.map_or(Json::Null, Json::String),
    );
    options.insert(
        "forkedFromMessageId".into(),
        anchor.map_or(Json::Null, |m| Json::String(m.id.as_str().into())),
    );
    options.insert("forkedAt".into(), Json::String(ctx.now()?.into()));
    if request.side_chat {
        options.insert("sideChat".into(), Json::Bool(true));
    }
    let created = conversations::create_raw(
        ctx,
        wid,
        &serde_json::to_string(&Summary { title, options })?,
    )?;
    let parsed = summary(&created)?;
    let id = parsed.options["id"]
        .text()
        .ok_or_else(|| {
            Error::new(
                500,
                "conversation_fork_identity_invalid",
                "Fork conversation has no identity.",
            )
        })?
        .to_owned();
    let mut kept = std::collections::HashSet::new();
    for (index, message) in rows.iter_mut().enumerate() {
        if !says_whose_words(&message.id) || !kept.insert(message.id.clone()) {
            message.id = format!("fork-{id}-{index}-{}", ctx.next_id())
                .chars()
                .take(160)
                .collect();
        }
        message.conversation_id = id.clone();
        if message.origin_conversation_id.is_none() {
            message.origin_conversation_id = Some(cid.clone())
        }
    }
    if !rows.is_empty() {
        messages::append(ctx, wid, &id, &rows, AppendAuthority::Fork)?;
    }
    // The copied messages are what the person already has on screen, not a
    // new reply (Node's `forkWorkspaceConversation`): the copy is born read up
    // to the activity it copied, so a hidden side chat never lights the unread
    // badges. A turn of the copy's own lands later and is unread again.
    conversations::mark_read_through_last_activity(ctx, wid, &id)?;
    Ok(conversations::raw_get(ctx, wid, &id)?.unwrap_or(created))
}

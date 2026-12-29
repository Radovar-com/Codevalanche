//! Create a normal conversation or an empty continuation. Only the native
//! owner resolves the source. Never accept a transcript or a session id.
use super::*;

struct Anchor {
    source: String,
    message: String,
    run: String,
    title: JsString,
}

fn anchor(ctx: &Context, wid: &str, body: &Body) -> Result<Option<Anchor>> {
    if body.field("resumeFromConversationId").is_none() && body.field("resumeFromMessageId").is_none() {
        return Ok(None);
    }
    let invalid = || Error::new(400, "conversation_history_unavailable", "conversation_history_unavailable");
    let source = text(body, "resumeFromConversationId").ok_or_else(invalid)?;
    let message = text(body, "resumeFromMessageId").ok_or_else(invalid)?;
    let choice = body.field("modelPreference").and_then(|v| v.field("modelChoice")).ok_or_else(invalid)?;
    if source != messages::normalize_id(&source)
        || ["coordinator", "projectlessTask", "sideChat"].iter().any(|key| bool_field(body, key) == Some(true))
        || body.field("title").is_some()
        || text(body, "initialPrompt").is_none_or(|s| s.trim().is_empty() || s.trim_start().starts_with('/'))
        || text(body, "idempotencyKey").is_none_or(|s| s.trim().is_empty())
        || text(&choice, "harnessId").as_deref() != Some("claude-code")
    {
        return Err(invalid());
    }
    let old = conversations::get_import(ctx, wid, &source)?.ok_or_else(invalid)?;
    let rows = messages::list(ctx, wid, &source)?;
    let last = rows.iter().rev().find(|row| matches!(row.role.as_str(), "user" | "assistant"))
        .ok_or_else(invalid)?;
    let run = last.run_id.as_deref().filter(|id| !id.is_empty()).ok_or_else(invalid)?;
    if last.role != "assistant" || last.origin_conversation_id.is_some()
        || last.id != message || message != format!("desktop-run-assistant:{run}")
    {
        return Err(invalid());
    }
    Ok(Some(Anchor { source, message, run: run.into(), title: old.title }))
}

pub(super) fn create_input(ctx: &Context, wid: &str, body: &Body) -> Result<String> {
    let anchor = anchor(ctx, wid, body)?;
    let supplied = body.field("title").and_then(|v| v.string());
    let source = if supplied.is_some() {
        if bool_field(body, "titleIsPlaceholder") == Some(true) {
            "default"
        } else {
            "user"
        }
    } else {
        "default"
    };
    let derived = if supplied.is_none() {
        body.field("initialPrompt")
            .and_then(|v| v.string())
            .and_then(|s| prompt_title(&s))
            .or_else(|| anchor.as_ref().map(|anchor| anchor.title.clone()))
    } else {
        None
    };
    let source = if derived.is_some() { "prompt" } else { source };
    let mut fields = vec![format!(
        "\"titleSource\":{}",
        serde_json::to_string(source)?
    )];
    if let Some(title) = supplied.or(derived) {
        fields.push(format!("\"title\":{}", title.to_json()));
    }
    for key in ["projectlessTask", "sideChat", "coordinator"] {
        if let Some(value) = body.field(key) {
            fields.push(format!(
                "{}:{}",
                serde_json::to_string(key)?,
                value.raw.get()
            ));
        }
    }
    for (key, max) in [
        ("modelId", 160),
        ("reasoningEffort", 64),
        ("permissionMode", 256),
        ("idempotencyKey", 200),
    ] {
        if let Some(value) = body.field(key).filter(|value| {
            value.kind() == "null" || value.string().is_some_and(|s| !s.is_empty() && s.len() <= max)
        }) {
            fields.push(format!("{}:{}", serde_json::to_string(key)?, value.raw.get()));
        }
    }
    conversations::preference::create_fields(body, &mut fields)?;
    if let Some(anchor) = anchor {
        fields.push(String::from("\"compactResume\":true"));
        for (key, value) in [
            ("forkedFromConversationId", anchor.source),
            ("forkedFromRunId", anchor.run),
            ("forkedFromMessageId", anchor.message),
            ("forkedAt", ctx.now()?),
        ] {
            fields.push(format!("\"{key}\":{}", serde_json::to_string(&value)?));
        }
    }
    Ok(format!("{{{}}}", fields.join(",")))
}

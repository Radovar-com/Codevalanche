use super::*;
use chrono::TimeZone;
pub(super) fn identifier(value: &Json, field: &str) -> Result<JsString> {
    let Some(value) = value.string() else {
        return Err(error("invalid_identity", field));
    };
    if value.is_empty()
        || value.len() > 256
        || value != &value.trim()
        || value.units().iter().any(|c| *c < 0x20 || *c == 0x7f)
    {
        return Err(error("invalid_identity", field));
    }
    Ok(value.clone())
}
pub(super) fn identity(value: &Identity) -> Result<()> {
    for (name, value) in [
        ("tenantId", &value.tenant_id),
        ("workspaceId", &value.workspace_id),
        ("conversationId", &value.conversation_id),
    ] {
        identifier(&Json::String(value.clone()), name)?;
    }
    Ok(())
}
pub(super) fn parse_identity(raw: &Json) -> Result<Identity> {
    Ok(Identity {
        tenant_id: identifier(raw.get("tenantId"), "tenantId")?,
        workspace_id: identifier(raw.get("workspaceId"), "workspaceId")?,
        conversation_id: identifier(raw.get("conversationId"), "conversationId")?,
    })
}
pub(super) fn same_identity(a: &Identity, b: &Identity) -> bool {
    a.tenant_id == b.tenant_id
        && a.workspace_id == b.workspace_id
        && a.conversation_id == b.conversation_id
}
pub(super) fn identity_json(value: &Identity) -> Json {
    object([
        ("tenantId", Json::String(value.tenant_id.clone())),
        ("workspaceId", Json::String(value.workspace_id.clone())),
        (
            "conversationId",
            Json::String(value.conversation_id.clone()),
        ),
    ])
}
pub(super) fn safe_number(value: &Json, min: f64, max: f64) -> Option<f64> {
    value.number().filter(|n| {
        n.is_finite() && n.fract() == 0.0 && *n >= min && *n <= max && n.abs() <= 9007199254740991.0
    })
}
pub(super) fn sha(value: &Json, field: &str) -> Result<String> {
    value
        .text()
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(|| error("invalid_input", field))
}
pub(super) fn date(value: &Json, field: &str) -> Result<i64> {
    let s = value
        .string()
        .and_then(|s| String::from_utf16(s.trim().units()).ok())
        .ok_or_else(|| error("invalid_input", field))?;
    if let Ok(date) = chrono::DateTime::parse_from_rfc3339(&s) {
        return Ok(date.timestamp_millis());
    }
    if let Ok(date) = chrono::DateTime::parse_from_rfc2822(&s) {
        return Ok(date.timestamp_millis());
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d") {
        return Ok(date
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_utc()
            .timestamp_millis());
    }
    if let Ok(date) = chrono::NaiveDateTime::parse_from_str(&s, "%Y-%m-%dT%H:%M:%S%.f") {
        if let Some(date) = chrono::Local.from_local_datetime(&date).earliest() {
            return Ok(date.timestamp_millis());
        }
    }
    Err(error("invalid_input", field))
}
pub(super) fn watermark(value: &Json) -> Result<(usize, String)> {
    let s = value
        .text()
        .ok_or_else(|| error("invalid_input", "watermark"))?;
    let mut parts = s.split(':');
    if parts.next() != Some("ctv1") {
        return Err(error("invalid_input", "watermark"));
    }
    let revision = parts
        .next()
        .filter(|s| !s.is_empty() && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| *n <= 9007199254740991)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| error("invalid_input", "watermark"))?;
    let digest = parts
        .next()
        .ok_or_else(|| error("invalid_input", "watermark"))?;
    if parts.next().is_some() {
        return Err(error("invalid_input", "watermark"));
    }
    sha(&string(digest), "watermark")?;
    Ok((revision, digest.into()))
}
pub(super) fn canonical_message(raw: &Json, field: &str) -> Result<Json> {
    let id = identifier(raw.get("id"), &format!("{field}.id"))?;
    let body = raw
        .get("body")
        .string()
        .filter(|s| s.len() <= 1000000)
        .ok_or_else(|| error("invalid_input", &format!("{field}.body")))?;
    date(raw.get("createdAt"), &format!("{field}.createdAt"))?;
    Ok(object([
        ("id", Json::String(id)),
        ("body", Json::String(body.clone())),
        ("createdAt", raw.get("createdAt").clone()),
    ]))
}
pub(super) fn replay_facts(raw: &Json) -> Result<Json> {
    if !truthy(raw) {
        return Ok(Json::Array(Vec::new()));
    }
    let Json::Array(facts) = raw else {
        return Err(error("invalid_input", "replayFacts"));
    };
    if facts.len() > 64 {
        return Err(error("invalid_input", "replayFacts"));
    }
    let mut total = 0usize;
    let mut result = Vec::new();
    for (index, fact) in facts.iter().enumerate() {
        if !fact.get("kind").eq("context") && !fact.get("kind").eq("tool") {
            return Err(error("invalid_input", &format!("replayFacts.{index}.kind")));
        }
        let source = identifier(fact.get("source"), &format!("replayFacts.{index}.source"))?;
        let content = fact
            .get("content")
            .string()
            .filter(|s| s.len() <= 32000)
            .ok_or_else(|| error("invalid_input", &format!("replayFacts.{index}.content")))?;
        total += content.len();
        if total > 256000 {
            return Err(error("invalid_input", "replayFacts.total"));
        }
        let digest = sha(
            fact.get("contentHash"),
            &format!("replayFacts.{index}.contentHash"),
        )?;
        if digest != hash_text(content) {
            return Err(error(
                "invalid_input",
                &format!("replayFacts.{index}.hash_mismatch"),
            ));
        }
        result.push(object([
            ("kind", fact.get("kind").clone()),
            ("source", Json::String(source)),
            ("content", Json::String(content.clone())),
            ("contentHash", string(&digest)),
        ]));
    }
    Ok(Json::Array(result))
}
pub(super) fn build_hashes(user: &Json, assistant: &Json, facts: &Json) -> Result<Json> {
    let user = canonical_message(user, "userMessage")?;
    let assistant = canonical_message(assistant, "assistantMessage")?;
    let facts = replay_facts(facts)?;
    let context = Json::Array(
        facts
            .array()
            .iter()
            .filter(|f| f.get("kind").eq("context"))
            .cloned()
            .collect(),
    );
    let tools = Json::Array(
        facts
            .array()
            .iter()
            .filter(|f| f.get("kind").eq("tool"))
            .cloned()
            .collect(),
    );
    Ok(object([
        (
            "userMessageHash",
            string(&sha_json(&Json::Array(vec![
                string("user-message-v1"),
                user,
            ]))),
        ),
        (
            "assistantMessageHash",
            string(&sha_json(&Json::Array(vec![
                string("assistant-message-v1"),
                assistant,
            ]))),
        ),
        (
            "contextHash",
            string(&sha_json(&Json::Array(vec![
                string("context-facts-v1"),
                context,
            ]))),
        ),
        (
            "toolResultHash",
            if tools.array().is_empty() {
                Json::Null
            } else {
                string(&sha_json(&Json::Array(vec![
                    string("tool-facts-v1"),
                    tools,
                ])))
            },
        ),
    ]))
}
pub(super) fn hashes(raw: &Json) -> Result<()> {
    for key in ["userMessageHash", "assistantMessageHash", "contextHash"] {
        sha(raw.get(key), key)?;
    }
    if has(raw, "toolResultHash") && !null(raw.get("toolResultHash")) {
        sha(raw.get("toolResultHash"), "toolResultHash")?;
    }
    Ok(())
}
pub(super) fn executed(raw: &Json) -> Result<()> {
    let started = date(raw.get("startedAt"), "startedAt")?;
    let completed = date(raw.get("completedAt"), "completedAt")?;
    if completed < started {
        return Err(error("invalid_input", "completedAt_before_startedAt"));
    }
    if ![
        "completed",
        "completed_with_warnings",
        "failed",
        "cancelled",
    ]
    .iter()
    .any(|s| raw.get("terminalStatus").eq(s))
    {
        return Err(error("invalid_input", "terminalStatus"));
    }
    if !matches!(raw.get("fallbackUsed"), Json::Bool(_)) {
        return Err(error("invalid_input", "fallbackUsed"));
    }
    let response = raw.get("responseContract");
    if !has(raw, "responseContract") || !null(response) {
        if !["valid", "recovered", "fallback"]
            .iter()
            .any(|s| response.get("status").eq(s))
        {
            return Err(error("invalid_input", "responseContract.status"));
        }
        if safe_number(response.get("invocationCount"), 1.0, 16.0).is_none() {
            return Err(error("invalid_input", "responseContract.invocationCount"));
        }
        if !has(response, "issue") || !null(response.get("issue")) {
            if response
                .get("issue")
                .string()
                .is_none_or(|s| s.is_empty() || s.len() > 4000)
            {
                return Err(error("invalid_input", "responseContract.issue"));
            }
        }
    }
    for key in [
        "providerId",
        "selectedModelId",
        "executedModelId",
        "requestedMode",
        "resolvedMode",
    ] {
        identifier(raw.get(key), key)?;
    }
    if !has(raw, "reasoningEffort") || !null(raw.get("reasoningEffort")) {
        identifier(raw.get("reasoningEffort"), "reasoningEffort")?;
    }
    Ok(())
}
pub(super) fn provider_reference(raw: &Json) -> Result<()> {
    if null(raw) {
        return Ok(());
    }
    identifier(raw.get("kind"), "providerReference.kind")?;
    if raw
        .get("opaque")
        .string()
        .is_none_or(|s| s.is_empty() || s.len() > 4096)
    {
        return Err(error("invalid_input", "providerReference.opaque"));
    }
    Ok(())
}

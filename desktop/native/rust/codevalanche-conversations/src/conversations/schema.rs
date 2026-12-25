use super::*;
pub(super) fn raw_metadata(values: &RawMetadata) -> Result<()> {
    for (key, value) in values {
        let max = STRING_METADATA
            .iter()
            .find(|(field, _)| *field == key)
            .map(|(_, max)| *max)
            .ok_or_else(|| messages::fail("conversation_summary_invalid"))?;
        // The summary schema's zod `.max`, in code points (never bytes).
        if value.is_empty() || value.code_points() > max {
            return Err(messages::fail("conversation_summary_invalid"));
        }
    }
    Ok(())
}
/// A zod string's `.min`/`.max`: zod 4 counts code points, not UTF-16 units.
fn text(v: &Value, min: usize, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| (min..=max).contains(&s.chars().count()))
}
fn datetime(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(s).is_ok())
}
/// Every key after `titleSource`, in the TS schema's shape order
/// (`CodevalancheWorkspaceConversationSummarySchema`): zod rebuilds each entry
/// in that order before the ledger writes it and drops keys it does not
/// declare, so this is the whole set a row carries. The schema gate
/// (`tests/chat/fn4-summary-schema-gate-oracle.mjs`) fails when TS adds one.
fn copy(old: &Map<String, Value>, map: &mut Map<String, Value>, keys: &[&str]) {
    for &k in keys {
        let default = if matches!(k, "pinned" | "archived" | "lastRunFailed") {
            json!(false)
        } else {
            Value::Null
        };
        map.insert(k.into(), old.get(k).cloned().unwrap_or(default));
    }
}
pub(super) fn shape(old: &Map<String, Value>, map: &mut Map<String, Value>) -> Result<()> {
    copy(old, map, &["pinned", "archived", "createdAt", "updatedAt"]);
    copy(
        old,
        map,
        &["lastRunId", "lastActivityId", "lastActivityOrder", "lastRunFailed"],
    );
    copy(old, map, &["readAt", "modelId"]);
    super::preference::keep(old, map);
    if let Some(v) = old.get("coordinatorIntent") {
        map.insert("coordinatorIntent".into(), coordinator_intent(v)?);
    }
    copy(old, map, &["reasoningEffort", "permissionMode"]);
    copy(
        old,
        map,
        &["automationProvenance", "internalVoiceParentConversationId"],
    );
    if let Some(v) = old.get("sideChat") {
        if !v.is_boolean() {
            return Err(messages::fail("conversation_summary_invalid"));
        }
        map.insert("sideChat".into(), v.clone());
    }
    // Optional: only rows whose agent has replied since 8 Nov 2026 carry it.
    if let Some(v) = old.get("lastReplyRecap") {
        if !text(v, 1, 160) {
            return Err(messages::fail("conversation_summary_invalid"));
        }
        map.insert("lastReplyRecap".into(), v.clone());
    }
    copy(
        old,
        map,
        &["archiveRecord"],
    );
    // Kept only while it names the archive the row is in: an older build that
    // archives or brings back the chat writes the mark back as it found it.
    let archived_at = old.get("archiveRecord").map(|record| &record["archivedAt"]);
    if let Some(at) = old.get("archivedWithProject").filter(|at| at.is_string() && archived_at == Some(at)) {
        map.insert("archivedWithProject".into(), at.clone());
    }
    copy(old, map, &["projectlessTaskBinding", "deletedAt"]);
    copy(old, map, &["forkedFromConversationId", "forkedFromRunId"]);
    copy(old, map, &["forkedFromMessageId", "forkedAt"]);
    Ok(())
}
/// `coordinatorIntent: z.object({ admittedRunId: z.string().min(1).nullable() }).strict().optional()`.
/// Written by the Projects coordinator creation/admission owners; the native
/// ledger keeps it exactly (a lost mark leaves the Lead without its conversation).
pub(super) fn coordinator_intent(v: &Value) -> Result<Value> {
    let object = v
        .as_object()
        .filter(|o| o.len() == 1)
        .ok_or_else(|| messages::fail("conversation_summary_invalid"))?;
    let run = object
        .get("admittedRunId")
        .ok_or_else(|| messages::fail("conversation_summary_invalid"))?;
    if !run.is_null() && !text(run, 1, usize::MAX) {
        return Err(messages::fail("conversation_summary_invalid"));
    }
    Ok(json!({ "admittedRunId": run }))
}
pub(super) fn rest(map: &mut Map<String, Value>) -> Result<()> {
    for (k, max) in [
        ("lastRunId", usize::MAX),
        ("lastActivityId", 96),
        ("lastActivityOrder", 160),
        ("modelId", usize::MAX),
        ("permissionMode", 256),
        ("internalVoiceParentConversationId", 96),
        ("forkedFromConversationId", usize::MAX),
        ("forkedFromRunId", usize::MAX),
        ("forkedFromMessageId", usize::MAX),
    ] {
        if !map[k].is_null() && !text(&map[k], 1, max) {
            return Err(messages::fail("conversation_summary_invalid"));
        }
    }
    for k in ["createdAt", "updatedAt", "readAt", "deletedAt", "forkedAt"] {
        if !map[k].is_null() && !datetime(&map[k]) {
            return Err(messages::fail("conversation_summary_invalid"));
        }
    }
    if !map["automationProvenance"].is_null() {
        let p = &map["automationProvenance"];
        let id = p["automationId"].as_str().unwrap_or("").trim();
        if p["version"] != 1
            || id.is_empty()
            || id.chars().count() > 256
            || !matches!(
                p["kind"].as_str(),
                Some("standalone" | "dedicated" | "heartbeat")
            )
        {
            return Err(messages::fail("conversation_summary_invalid"));
        }
        let normalized = json!({"version":1,"automationId":id,"kind":p["kind"]});
        map.insert("automationProvenance".into(), normalized);
    }
    if !map["archiveRecord"].is_null() {
        let p = &map["archiveRecord"];
        if !datetime(&p["archivedAt"])
            || !matches!(p["reason"].as_str(), Some("manual" | "auto_inactive"))
            || !text(&p["originWorkspaceId"], 1, 128)
            || p.get("inactiveDays").is_some_and(|v| {
                !v.is_null() && v.as_u64().is_none_or(|n| n == 0 || n > 9007199254740991)
            })
            || p.get("originWorkspaceName")
                .is_some_and(|v| !text(v, 0, 200))
            || p.get("originWorkspaceRootDir")
                .is_some_and(|v| !text(v, 0, 4096))
            || p.get("originProjectless").is_some_and(|v| !v.is_boolean())
        {
            return Err(messages::fail("conversation_summary_invalid"));
        }
        let normalized = json!({"archivedAt":p["archivedAt"],"reason":p["reason"],"inactiveDays":p.get("inactiveDays").cloned().unwrap_or(Value::Null),"originWorkspaceId":p["originWorkspaceId"],"originWorkspaceName":p.get("originWorkspaceName").cloned().unwrap_or(json!("")),"originWorkspaceRootDir":p.get("originWorkspaceRootDir").cloned().unwrap_or(json!("")),"originProjectless":p.get("originProjectless").cloned().unwrap_or(json!(false))});
        map.insert("archiveRecord".into(), normalized);
    }
    if !map["projectlessTaskBinding"].is_null() {
        let p = &map["projectlessTaskBinding"];
        if !text(&p["conversationId"], 1, 96)
            || !text(&p["workspaceId"], 1, 128)
            || p["managed"] != true
            || p.get("workspaceRootDir").is_some_and(|v| !text(v, 0, 4096))
        {
            return Err(messages::fail("conversation_summary_invalid"));
        }
        let normalized = json!({"conversationId":p["conversationId"],"workspaceId":p["workspaceId"],"workspaceRootDir":p.get("workspaceRootDir").cloned().unwrap_or(json!("")),"managed":true});
        map.insert("projectlessTaskBinding".into(), normalized);
    }
    Ok(())
}

pub(super) fn metadata_null(row: &Summary, key: &str) -> bool {
    !row.raw_metadata.contains_key(key) && row.rest.get(key).is_none_or(Value::is_null)
}
pub(super) fn metadata_string(row: &Summary, key: &str) -> Option<JsString> {
    row.raw_metadata.get(key).cloned().or_else(|| {
        row.rest
            .get(key)
            .and_then(Value::as_str)
            .map(JsString::from)
    })
}

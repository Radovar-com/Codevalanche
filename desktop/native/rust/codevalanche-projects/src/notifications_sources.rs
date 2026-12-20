use super::*;
pub struct PersistedSources;
fn ledger(
    ctx: &ProjectsContext,
    m: &Value,
    file: &str,
    key: Option<&str>,
) -> ProjectsResult<Vec<Value>> {
    let root = ctx.metadata_root(m)?;
    let path = fs::checked_path(&root, &format!(".creator/{file}"), false)?;
    if !path.exists() {
        return Ok(vec![]);
    }
    let bytes = std::fs::read(&path)?;
    if bytes.len() > 32 * 1024 * 1024 {
        return Err(ProjectsError::new(
            500,
            "notification_projection_unreadable",
            "Notification projection exceeds the read budget.",
        ));
    }
    if bytes.iter().all(u8::is_ascii_whitespace) {
        if file == "archive-deletions.json" {
            return Err(ProjectsError::new(
                500,
                "notification_projection_invalid",
                "Invalid workspace archive deletion records.",
            ));
        }
        return Ok(vec![]);
    }
    let value: Value = serde_json::from_slice(&bytes)?;
    let rows = if let Some(key) = key {
        if !value["workspaceId"].is_string() || !value[key].is_array() {
            return Err(ProjectsError::new(
                500,
                "notification_projection_invalid",
                "Invalid workspace notification projection.",
            ));
        }
        value[key].as_array().unwrap()
    } else {
        value.as_array().ok_or_else(|| {
            ProjectsError::new(
                500,
                "notification_projection_invalid",
                "Invalid workspace notification projection.",
            )
        })?
    };
    Ok(rows.clone())
}
fn archived(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Vec<Value>> {
    ledger(ctx, m, "archive-deletions.json", None)
}
fn valid_conversation(c: &Value) -> bool {
    let string = |key: &str, max: usize| {
        c[key]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= max)
    };
    string("id", 96)
        && string("workspaceId", usize::MAX)
        && string("title", 120)
        && ["createdAt", "updatedAt"].iter().all(|k| {
            c[*k]
                .as_str()
                .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
        })
        && ["pinned", "archived"]
            .iter()
            .all(|k| c.get(*k).is_none_or(Value::is_boolean))
        && [
            "lastRunId",
            "lastActivityId",
            "lastActivityOrder",
            "readAt",
            "deletedAt",
            "internalVoiceParentConversationId",
        ]
        .iter()
        .all(|k| {
            c.get(*k)
                .is_none_or(|v| v.is_null() || v.as_str().is_some_and(|s| !s.is_empty()))
        })
}
impl NotificationSources for PersistedSources {
    fn conversations(&self, ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Vec<Conversation>> {
        let rows = ledger(ctx, m, "conversations.json", Some("conversations"))?;
        let archived = archived(ctx, m)?;
        let mut conversations = vec![];
        for row in rows {
            if !valid_conversation(&row) {
                return Err(ProjectsError::new(
                    500,
                    "notification_projection_invalid",
                    "Invalid workspace conversation summary.",
                ));
            }
            let conversation: Conversation = serde_json::from_value(row)?;
            if !conversation.archived
                && conversation.deleted_at.is_none()
                && conversation.internal_voice_parent_conversation_id.is_none()
                && !archived
                    .iter()
                    .any(|a| a["conversationId"] == conversation.id)
            {
                conversations.push(conversation)
            }
        }
        conversations.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then(b.updated_at.cmp(&a.updated_at))
        });
        Ok(conversations)
    }
    fn terminal_runs(&self, ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Vec<TerminalRun>> {
        let deleted = archived(ctx, m)?;
        let mut out = vec![];
        for mut row in ledger(ctx, m, "agent-loops.json", Some("runs"))? {
            if deleted.iter().any(|a| {
                a["conversationId"] == row["conversationId"]
                    || a["runIds"]
                        .as_array()
                        .is_some_and(|ids| ids.contains(&row["id"]))
            }) {
                continue;
            }
            if !row.is_object() {
                return Err(ProjectsError::new(
                    500,
                    "notification_projection_invalid",
                    "Invalid terminal run projection.",
                ));
            }
            row["runId"] = row["id"].clone();
            let run: TerminalRun = serde_json::from_value(row)?;
            if run.run_id.is_empty() || run.completed_at.is_empty() {
                return Err(ProjectsError::new(
                    500,
                    "notification_projection_invalid",
                    "Invalid terminal run projection.",
                ));
            }
            out.push(run)
        }
        Ok(out)
    }
    fn paused_runs(&self, ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Vec<PausedRun>> {
        let mut out = vec![];
        for row in ledger(ctx, m, "paused-agent-runs.json", Some("pausedRuns"))? {
            let state = registry::text(&row["resumeLifecycle"], "state");
            if matches!(state, "completed" | "cancelled") {
                continue;
            }
            if row["workspaceId"] != m["id"] || row["request"]["workspaceId"] != m["id"] {
                continue;
            }
            let id = registry::text(&row, "id");
            let at = registry::text(&row, "createdAt");
            if id.is_empty()
                || chrono::DateTime::parse_from_rfc3339(at).is_err()
                || !row["originalInput"].is_object()
            {
                return Err(ProjectsError::new(
                    500,
                    "notification_projection_invalid",
                    "Invalid paused run projection.",
                ));
            }
            out.push(PausedRun {
                paused_run_id: id.into(),
                conversation_id: row["originalInput"]["conversationId"]
                    .as_str()
                    .map(str::to_string),
                created_at: at.into(),
                state: if matches!(state, "claimed" | "started") {
                    "resume_in_progress"
                } else {
                    "waiting_for_answers"
                }
                .into(),
            })
        }
        Ok(out)
    }
}

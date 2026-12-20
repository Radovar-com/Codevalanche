use super::*;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRun {
    pub id: String,
    pub source_id: String,
    pub mode: String,
    pub started_at: String,
    pub finished_at: String,
    pub conversations_imported: usize,
    pub conversations_updated: usize,
    pub messages_imported: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversations_forked: Option<usize>,
    /// Conversations in a file import that had nothing to show or could not be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversations_skipped: Option<usize>,
    pub error: Option<JsString>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub outcome: String,
    pub tracking_conversation_id: String,
    pub messages_imported: usize,
    pub forked_conversation_id: Option<String>,
    pub forked_title: Option<JsString>,
    pub error: Option<JsString>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProvenance {
    pub source_id: String,
    pub source_label: String,
    pub external_id: JsString,
    pub workspace_id: String,
    pub conversation_id: String,
    pub tracking: bool,
    pub generation: u32,
    pub has_local_messages: bool,
    pub pending_upstream_message_count: usize,
    pub last_sync_at: Option<String>,
    pub tracking_conversation_id: String,
    pub supports_force_sync: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn force_sync(
    state: &mut ImportState,
    workspace_id: &str,
    conversation_id: &str,
    source_available: bool,
    upstream: Option<&ExternalConversation>,
    sink: &mut impl ImportSink,
    now: &str,
    run_id: &str,
) -> Result<SyncResult, String> {
    let Some((stored_key, record, tracking)) = find_record(state, workspace_id, conversation_id)
    else {
        return Ok(sync_result(
            "not_imported",
            conversation_id,
            Some("This conversation was not imported from another app.".into()),
        ));
    };
    if !tracking {
        return Ok(sync_result(
            "released",
            &record.conversation_id,
            Some("This copy keeps your changes and no longer follows the source app.".into()),
        ));
    }
    if !source_available {
        return Ok(sync_result(
            "source_unavailable",
            &record.conversation_id,
            Some(
                if record.source_id == "chatgpt-export" {
                    "Re-import the ChatGPT export file from Settings → Import."
                } else {
                    "This source cannot re-read a single conversation on this machine."
                }
                .into(),
            ),
        ));
    }
    let Some(upstream) = upstream else {
        return Ok(sync_result(
            "source_unavailable",
            &record.conversation_id,
            Some(
                format!(
                    "This conversation no longer exists in {}.",
                    source_label(&record.source_id)
                )
                .into(),
            ),
        ));
    };
    let key = conversation_key(&record.source_id, &record.external_id);
    let pending = select_pending(upstream, &record.imported_external_ids);
    if pending.is_empty() {
        let mut next = record.clone();
        next.source_path = upstream.source_path.clone().or(record.source_path);
        next.touch_fields(&["sourcePath"]);
        state.conversations.insert(key, next);
        return Ok(sync_result("up_to_date", &record.conversation_id, None));
    }
    assert_exclusive(state, &stored_key, None, &record)?;
    let fast_forward = if has_local_messages(sink, &record.workspace_id, &record.conversation_id)? {
        None
    } else {
        let appended = append_upstream(
            sink,
            &record.workspace_id,
            &record.conversation_id,
            upstream,
            record.generation.unwrap_or(1),
            Some(record.identity_version.unwrap_or(1)),
            &pending,
        )?;
        (!appended.mirror_claimed).then_some(appended.external_ids)
    };
    if let Some(appended) = fast_forward {
        let mut next = record.clone();
        next.source_path = upstream
            .source_path
            .clone()
            .or_else(|| record.source_path.clone());
        next.imported_external_ids.extend(appended.iter().cloned());
        next.updated_at = now.into();
        next.touch_fields(&["sourcePath", "importedExternalIds", "updatedAt"]);
        state.conversations.insert(key, next);
        record_import_run(
            state,
            build_run_summary(
                &record.source_id,
                "manual",
                now,
                run_id,
                &ImportOutcome {
                    conversations_updated: 1,
                    messages_imported: appended.len(),
                    ..Default::default()
                },
            ),
        );
        let mut result = sync_result("fast_forwarded", &record.conversation_id, None);
        result.messages_imported = appended.len();
        return Ok(result);
    }
    let (fork_id, title, appended) = fork_upstream(state, &key, &record, upstream, sink, now)?;
    record_import_run(
        state,
        build_run_summary(
            &record.source_id,
            "manual",
            now,
            run_id,
            &ImportOutcome {
                conversations_forked: 1,
                messages_imported: appended.len(),
                ..Default::default()
            },
        ),
    );
    let mut result = sync_result("forked", &fork_id, None);
    result.messages_imported = appended.len();
    result.forked_conversation_id = Some(fork_id);
    result.forked_title = Some(title);
    Ok(result)
}

/// `upstream` is an optional caller-performed read-only peek. An unavailable
/// source is represented by None and contributes zero pending messages.
pub fn resolve_provenance(
    state: &ImportState,
    workspace_id: &str,
    conversation_id: &str,
    sink: &mut impl ImportSink,
    upstream: Option<&ExternalConversation>,
    supports_force_sync: bool,
) -> Result<Option<ImportProvenance>, String> {
    let Some((_, record, tracking)) = find_record(state, workspace_id, conversation_id) else {
        return Ok(None);
    };
    Ok(Some(ImportProvenance {
        source_id: record.source_id.clone(),
        source_label: source_label(&record.source_id).into(),
        external_id: record.external_id.clone(),
        workspace_id: record.workspace_id.clone(),
        conversation_id: conversation_id.into(),
        tracking,
        generation: record.generation.unwrap_or(1),
        has_local_messages: has_local_messages(sink, workspace_id, conversation_id)?,
        pending_upstream_message_count: if tracking && supports_force_sync {
            upstream
                .map(|c| select_pending(c, &record.imported_external_ids).len())
                .unwrap_or(0)
        } else {
            0
        },
        last_sync_at: state
            .sources
            .get(&record.source_id)
            .and_then(|s| s.last_sync_at.clone()),
        tracking_conversation_id: record.conversation_id,
        supports_force_sync: tracking && supports_force_sync,
    }))
}

fn find_record(
    state: &ImportState,
    workspace_id: &str,
    conversation_id: &str,
) -> Option<(JsString, ImportRecord, bool)> {
    for (key, record) in &state.conversations {
        if record.workspace_id != workspace_id {
            continue;
        }
        if record.conversation_id == conversation_id {
            return Some((key.clone(), record.clone(), true));
        }
        if record
            .released_conversation_ids
            .as_ref()
            .is_some_and(|ids| ids.iter().any(|id| id == conversation_id))
        {
            return Some((key.clone(), record.clone(), false));
        }
    }
    None
}
fn sync_result(outcome: &str, conversation_id: &str, error: Option<JsString>) -> SyncResult {
    SyncResult {
        outcome: outcome.into(),
        tracking_conversation_id: conversation_id.into(),
        error,
        ..Default::default()
    }
}

pub fn source_since_ms(state: &ImportState, source_id: &str) -> Option<f64> {
    state
        .sources
        .get(source_id)?
        .last_sync_at
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| {
            parse_date_ms(s)
                .map(|ms| (ms as f64 - 60_000.0).max(0.0))
                .unwrap_or(f64::NAN)
        })
}

/// Mirrors state-store save bounds without performing a write or changing the
/// live in-memory dedupe authority.
pub fn bounded_state(state: &ImportState) -> ImportState {
    let mut bounded = state.clone();
    bounded.history.truncate(50);
    for record in bounded.conversations.values_mut() {
        let start = record.imported_external_ids.len().saturating_sub(800);
        record.imported_external_ids.drain(..start);
    }
    bounded
}

pub fn build_run_summary(
    source_id: &str,
    mode: &str,
    now: &str,
    run_id: &str,
    outcome: &ImportOutcome,
) -> ImportRun {
    let error = outcome.errors.first().map(|first| {
        let mut error = first.clone();
        if outcome.errors.len() > 1 {
            error.push_str(&format!(" (+{} more)", outcome.errors.len() - 1));
        }
        error
    });
    ImportRun {
        id: run_id.into(),
        source_id: source_id.into(),
        mode: mode.into(),
        started_at: now.into(),
        finished_at: now.into(),
        conversations_imported: outcome.conversations_imported,
        conversations_updated: outcome.conversations_updated,
        messages_imported: outcome.messages_imported,
        conversations_forked: Some(outcome.conversations_forked),
        conversations_skipped: None,
        error,
    }
}
pub fn record_import_run(state: &mut ImportState, run: ImportRun) {
    state.history.insert(0, run);
    state.history.truncate(50);
}

#[allow(clippy::too_many_arguments)]
pub fn run_source(
    state: &mut ImportState,
    source_id: &str,
    mode: &str,
    conversations: Result<&[ExternalConversation], String>,
    sink: &mut impl ImportSink,
    now: &str,
    run_id: &str,
) -> ImportRun {
    let outcome = match conversations
        .and_then(|conversations| materialize(state, conversations, sink, now))
    {
        Ok(outcome) => outcome,
        Err(error) => ImportOutcome {
            errors: vec![error.into()],
            ..Default::default()
        },
    };
    if outcome.errors.is_empty() {
        state.sources.insert(
            source_id.into(),
            SourceState {
                last_sync_at: Some(now.into()),
            },
        );
    }
    let run = build_run_summary(source_id, mode, now, run_id, &outcome);
    record_import_run(state, run.clone());
    run
}
pub fn import_file_source(
    state: &mut ImportState,
    source_id: &str,
    mode: &str,
    conversations: &[ExternalConversation],
    sink: &mut impl ImportSink,
    now: &str,
    run_id: &str,
) -> Result<ImportRun, String> {
    let outcome = materialize(state, conversations, sink, now)?;
    let run = build_run_summary(source_id, mode, now, run_id, &outcome);
    record_import_run(state, run.clone());
    Ok(run)
}

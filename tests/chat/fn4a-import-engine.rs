use codevalanche_conversation_import::{
    engine::{
        bounded_state, force_sync, import_file_source, materialize, resolve_provenance, run_source,
        source_since_ms, ImportRecord, ImportState, SourceState,
    },
    sink::*,
    ExternalConversation, ExternalMessage, JsString,
};
use std::collections::{BTreeMap, BTreeSet};

const NOW: &str = "2026-10-28T12:00:00.000Z";
#[derive(Default)]
struct MemorySink {
    workspaces: BTreeSet<String>,
    conversations: BTreeMap<String, CreatedConversation>,
    messages: BTreeMap<String, Vec<ImportMessage>>,
    keys: BTreeMap<JsString, String>,
    chunks: Vec<usize>,
    deleted: BTreeSet<String>,
    creates: Vec<CreateConversation>,
    workspace_creates: Vec<CreateWorkspace>,
    fail_append: Option<usize>,
    local_after_read: Option<ImportMessage>,
}
impl ImportSink for MemorySink {
    fn workspace_exists(&mut self, id: &str) -> Result<bool, String> {
        Ok(self.workspaces.contains(id))
    }
    fn create_workspace(&mut self, input: &CreateWorkspace) -> Result<String, String> {
        let id = format!("w{}", self.workspaces.len() + 1);
        self.workspaces.insert(id.clone());
        self.workspace_creates.push(input.clone());
        Ok(id)
    }
    fn conversation_live(&mut self, _: &str, id: &str) -> Result<bool, String> {
        Ok(self.conversations.contains_key(id) && !self.deleted.contains(id))
    }
    fn create_conversation(
        &mut self,
        input: &CreateConversation,
    ) -> Result<CreatedConversation, String> {
        if let Some(id) = self.keys.get(&input.idempotency_key) {
            return Ok(self.conversations[id].clone());
        }
        let row = CreatedConversation {
            id: format!("c{}", self.conversations.len() + 1),
            title: input.title.clone(),
        };
        self.keys
            .insert(input.idempotency_key.clone(), row.id.clone());
        self.conversations.insert(row.id.clone(), row.clone());
        self.creates.push(input.clone());
        Ok(row)
    }
    fn list_messages(&mut self, _: &str, id: &str) -> Result<Vec<StoredMessage>, String> {
        let captured = self
            .messages
            .get(id)
            .into_iter()
            .flatten()
            .map(|m| StoredMessage {
                id: m.id.clone(),
                role: m.role.clone(),
                body: m.body.clone(),
            })
            .collect();
        if let Some(local) = self.local_after_read.take() {
            assert_eq!(local.conversation_id, id);
            self.messages.entry(id.into()).or_default().push(local);
        }
        Ok(captured)
    }
    fn append_messages(
        &mut self,
        _: &str,
        id: &str,
        messages: &[ImportMessage],
    ) -> Result<ImportAppend, String> {
        if self.messages.get(id).into_iter().flatten().any(|message| {
            !codevalanche_conversation_import::is_import_message_id(&message.id)
        }) {
            return Ok(ImportAppend::MirrorClaimed);
        }
        self.chunks.push(messages.len());
        if self.fail_append == Some(self.chunks.len()) {
            return Err("append failed".into());
        }
        let rows = self.messages.entry(id.into()).or_default();
        for m in messages {
            if !rows.iter().any(|x| x.id == m.id) {
                rows.push(m.clone());
            }
        }
        Ok(ImportAppend::Appended)
    }
}
fn conversation(id: &str, count: usize) -> ExternalConversation {
    ExternalConversation {
        source_id: "claude-code".into(),
        external_id: id.into(),
        legacy_external_id: None,
        identity_message_ids: None,
        title: "Hello".into(),
        project_dir: None,
        created_at: Some(NOW.into()),
        updated_at: Some(NOW.into()),
        source_path: Some("/fixtures/source.json".into()),
        branches: None,
        messages: (0..count)
            .map(|i| ExternalMessage {
                role: if i % 2 == 0 { "user" } else { "assistant" }.into(),
                text: format!("message {i}").into(),
                created_at: NOW.into(),
                external_id: format!("m{i}").into(),
                paired_external_id: None,
                model: None,
            })
            .collect(),
    }
}
fn record<'a>(state: &'a ImportState, key: &str) -> &'a ImportRecord {
    &state.conversations[&JsString::from(key)]
}

#[test]
fn surrogate_paths_survive_state_roundtrip_and_source_path_refresh() {
    let mut source = conversation("paths", 2);
    source.project_dir = Some(serde_json::from_str(r#""A\ud800B""#).unwrap());
    source.source_path = Some(serde_json::from_str(r#""/SRC/\udfff.json""#).unwrap());
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[source.clone()], &mut sink, NOW).unwrap();
    assert_eq!(
        sink.workspace_creates[0].name.to_json(),
        r#""Claude Code — A\ud800B""#
    );
    assert_eq!(
        state.workspaces.keys().next().unwrap().to_json(),
        r#""claude-code:a\ud800b""#
    );
    let saved = serde_json::to_string(&state).unwrap();
    assert!(saved.contains(r#""projectDir":"A\ud800B""#));
    assert!(saved.contains(r#""sourcePath":"/SRC/\udfff.json""#));
    let mut loaded: ImportState = serde_json::from_str(&saved).unwrap();
    assert_eq!(serde_json::to_string(&loaded).unwrap(), saved);
    source.source_path = Some(serde_json::from_str(r#""/Moved/\ud800.json""#).unwrap());
    let result = force_sync(
        &mut loaded,
        "w1",
        "c1",
        true,
        Some(&source),
        &mut sink,
        NOW,
        "cir_paths",
    )
    .unwrap();
    assert_eq!(result.outcome, "up_to_date");
    assert_eq!(
        record(&loaded, "claude-code:paths")
            .source_path
            .as_ref()
            .unwrap()
            .to_json(),
        r#""/Moved/\ud800.json""#
    );
}

#[test]
fn surrogate_path_basename_follows_native_platform_without_replacement() {
    let mut source = conversation("basename", 1);
    source.project_dir = Some(serde_json::from_str(r#""C:\\A\ud800B\\Leaf\udfff\\""#).unwrap());
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[source], &mut sink, NOW).unwrap();
    #[cfg(windows)]
    assert_eq!(
        sink.workspace_creates[0].name.to_json(),
        r#""Claude Code — Leaf\udfff""#
    );
    #[cfg(not(windows))]
    assert_eq!(
        sink.workspace_creates[0].name.to_json(),
        r#""Claude Code — C:\\A\ud800B\\Leaf\udfff\\""#
    );
    assert_eq!(
        state.workspaces.keys().next().unwrap().to_json(),
        r#""claude-code:c:\\a\ud800b\\leaf\udfff""#
    );
}

#[test]
fn fresh_import_rerun_and_incremental_sync_preserve_projection() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let first = materialize(&mut state, &[conversation("a", 2)], &mut sink, NOW).unwrap();
    assert_eq!(
        (first.conversations_imported, first.messages_imported),
        (1, 2)
    );
    assert_eq!(sink.messages["c1"][0].body, "message 0");
    assert_eq!(sink.messages["c1"][1].title, "Assistant turn");
    assert_eq!(sink.messages["c1"][0].model_id, "");
    let second = materialize(&mut state, &[conversation("a", 2)], &mut sink, NOW).unwrap();
    assert_eq!(
        (second.conversations_imported, second.messages_imported),
        (0, 0)
    );
    let third = materialize(&mut state, &[conversation("a", 3)], &mut sink, NOW).unwrap();
    assert_eq!(
        (third.conversations_updated, third.messages_imported),
        (1, 1)
    );
    assert_eq!(sink.conversations.len(), 1);
}

#[test]
fn keeps_last_hundred_before_blank_filter_and_appends_twenty_at_a_time() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let mut c = conversation("tail", 110);
    c.messages[15].text = "  ".into();
    let outcome = materialize(&mut state, &[c], &mut sink, NOW).unwrap();
    assert_eq!(outcome.messages_imported, 99);
    assert_eq!(sink.chunks, vec![20, 20, 20, 20, 19]);
    assert_eq!(sink.messages["c1"][0].body, "message 10");
    assert_eq!(
        record(&state, "claude-code:tail")
            .imported_external_ids
            .last()
            .unwrap(),
        "m109"
    );
}

#[test]
fn deleted_mirror_is_not_resurrected() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    sink.deleted.insert("c1".into());
    let before = state.clone();
    let result = materialize(&mut state, &[conversation("a", 2)], &mut sink, NOW).unwrap();
    assert_eq!(result.messages_imported, 0);
    assert_eq!(state, before);
    assert_eq!(sink.conversations.len(), 1);
}

#[test]
fn local_continuation_forks_whole_upstream_and_releases_old_mirror() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    let mut local = sink.messages["c1"][0].clone();
    local.id = "local-message".into();
    sink.messages.get_mut("c1").unwrap().push(local);
    let before = sink.messages["c1"].clone();
    let result = materialize(&mut state, &[conversation("a", 2)], &mut sink, NOW).unwrap();
    assert_eq!(
        (result.conversations_forked, result.messages_imported),
        (1, 2)
    );
    assert_eq!(sink.messages["c1"], before);
    let record = record(&state, "claude-code:a");
    assert_eq!(record.generation, Some(2));
    assert_eq!(record.identity_version, Some(2));
    assert_eq!(record.released_conversation_ids, Some(vec!["c1".into()]));
    assert_eq!(sink.creates[1].title, "Hello (synced 2026-10-28)");
    assert_eq!(
        sink.creates[1].forked_from_conversation_id.as_deref(),
        Some("c1")
    );
}

#[test]
fn native_import_does_not_append_upstream_after_a_local_message_commits() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    let mut local = sink.messages["c1"][0].clone();
    local.id = "local-interleaved-message".into();
    local.body = "The user's local continuation".into();
    let expected = vec![sink.messages["c1"][0].clone(), local.clone()];
    sink.local_after_read = Some(local);

    let result = materialize(&mut state, &[conversation("a", 2)], &mut sink, NOW).unwrap();

    assert!(
        sink.local_after_read.is_none(),
        "the local commit follows the captured read"
    );
    assert_eq!(
        sink.messages["c1"], expected,
        "the former mirror belongs to the local conversation"
    );
    let tracking = record(&state, "claude-code:a");
    assert_eq!(tracking.generation, Some(2));
    assert_eq!(tracking.released_conversation_ids, Some(vec!["c1".into()]));
    assert_eq!(sink.messages[&tracking.conversation_id].len(), 2);
    assert_eq!((result.conversations_forked, result.messages_imported), (1, 2));
}

#[test]
fn append_failure_keeps_record_unadvanced_and_retry_dedupes_partial_chunks() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    sink.fail_append = Some(2);
    let result = materialize(&mut state, &[conversation("a", 45)], &mut sink, NOW).unwrap();
    assert_eq!(result.errors, vec!["claude-code:a: append failed"]);
    assert!(state.conversations.is_empty());
    assert_eq!(sink.messages["c1"].len(), 20);
    sink.fail_append = None;
    let retry = materialize(&mut state, &[conversation("a", 45)], &mut sink, NOW).unwrap();
    assert_eq!(retry.messages_imported, 45);
    assert_eq!(sink.messages["c1"].len(), 45);
    assert_eq!(sink.conversations.len(), 1);
}

#[test]
fn bulk_lands_oldest_first_and_shares_normalized_project_workspace() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let mut newer = conversation("new", 1);
    newer.project_dir = Some("C:\\Project\\".into());
    let mut older = conversation("old", 1);
    older.project_dir = Some("c:\\project".into());
    older.updated_at = Some("2025-01-01T00:00:00.000Z".into());
    older.title = "Old".into();
    materialize(&mut state, &[newer, older], &mut sink, NOW).unwrap();
    assert_eq!(sink.creates[0].title, "Old");
    assert_eq!(sink.workspaces.len(), 1);
    assert_eq!(
        state.workspaces[&JsString::from("claude-code:c:\\project")],
        "w1"
    );
}

#[test]
fn duplicated_external_ids_match_ledger_idempotency_and_record_counts() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let mut c = conversation("dupe", 2);
    c.messages[1].external_id = "m0".into();
    let result = materialize(&mut state, &[c], &mut sink, NOW).unwrap();
    assert_eq!(result.messages_imported, 2);
    assert_eq!(
        record(&state, "claude-code:dupe").imported_external_ids,
        vec![JsString::from("m0"), JsString::from("m0")]
    );
    assert_eq!(sink.messages["c1"].len(), 1);
}

fn legacy_fixture() -> (ImportState, MemorySink, ExternalConversation) {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let old = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let mut legacy = conversation(old, 2);
    legacy.source_id = "chatgpt-export".into();
    materialize(&mut state, &[legacy.clone()], &mut sink, NOW).unwrap();
    let record = state
        .conversations
        .get_mut(&JsString::from(format!("chatgpt-export:{old}")))
        .unwrap();
    record.identity_version = None;
    let mut upstream = legacy;
    upstream.external_id = "tree-identity".into();
    upstream.legacy_external_id = Some(old.into());
    upstream.identity_message_ids = Some(vec!["m0".into(), "m1".into()]);
    (state, sink, upstream)
}

#[test]
fn legacy_adoption_moves_tracking_key_without_rewriting_ledger() {
    let (mut state, mut sink, upstream) = legacy_fixture();
    let before = sink.messages.clone();
    let result = materialize(&mut state, &[upstream], &mut sink, NOW).unwrap();
    assert_eq!(result.messages_imported, 0);
    assert_eq!(sink.messages, before);
    assert!(!state.conversations.contains_key(&JsString::from(
        "chatgpt-export:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    )));
    assert_eq!(
        record(&state, "chatgpt-export:tree-identity").conversation_id,
        "c1"
    );
    assert_eq!(
        record(&state, "chatgpt-export:tree-identity").identity_version,
        Some(2)
    );
}

#[test]
fn legacy_ambiguity_is_preflight_error_before_any_sink_write() {
    let (mut state, mut sink, mut upstream) = legacy_fixture();
    upstream.identity_message_ids = Some(vec!["m0".into()]);
    upstream.messages.truncate(1);
    let before = state.clone();
    let writes = sink.chunks.len();
    let result = materialize(
        &mut state,
        &[conversation("fresh", 1), upstream],
        &mut sink,
        NOW,
    );
    assert_eq!(result.unwrap_err(),"ChatGPT legacy conversation contains multiple source trees or this export is incomplete; existing conversations were left unchanged.");
    assert_eq!(state, before);
    assert_eq!(sink.chunks.len(), writes);
    assert_eq!(sink.conversations.len(), 1);
}

#[test]
fn shared_legacy_mirror_rejects_pending_append() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    let mut copy = record(&state, "claude-code:a").clone();
    copy.external_id = "b".into();
    state.conversations.insert("claude-code:b".into(), copy);
    let result = materialize(&mut state, &[conversation("a", 2)], &mut sink, NOW).unwrap();
    assert_eq!(result.errors,vec!["claude-code:a: Cannot append to a shared legacy import mirror; existing conversations were left unchanged."]);
    assert_eq!(sink.messages["c1"].len(), 1);
}

#[test]
fn loaded_record_retains_js_property_order_and_appends_new_properties_at_end() {
    let raw = r#"{"sourceId":"claude-code","externalId":"a","workspaceId":"w1","conversationId":"c1","projectDir":null,"importedExternalIds":["m0"],"updatedAt":"old"}"#;
    let loaded: ImportRecord = serde_json::from_str(raw).unwrap();
    assert_eq!(serde_json::to_string(&loaded).unwrap(), raw);
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    state.conversations.insert("claude-code:a".into(), loaded);
    materialize(&mut state, &[conversation("a", 2)], &mut sink, NOW).unwrap();
    let json = serde_json::to_string(record(&state, "claude-code:a")).unwrap();
    assert_eq!(
        json,
        r#"{"sourceId":"claude-code","externalId":"a","workspaceId":"w1","conversationId":"c1","projectDir":null,"importedExternalIds":["m0","m1"],"updatedAt":"2026-10-28T12:00:00.000Z","sourcePath":"/fixtures/source.json","generation":1}"#
    );
}

#[test]
fn error_prefix_keeps_isolated_utf16_external_identity() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let mut c = conversation("a", 1);
    c.external_id = JsString::from_units(vec![0xd800]);
    sink.fail_append = Some(1);
    let result = materialize(&mut state, &[c], &mut sink, NOW).unwrap();
    assert!(serde_json::to_string(&result)
        .unwrap()
        .contains(r#"claude-code:\ud800: append failed"#));
}

#[test]
fn workspace_name_preserves_js_slice_even_when_it_splits_a_surrogate_pair() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let mut c = conversation("a", 1);
    c.project_dir = Some(format!("{}😀", "x".repeat(105)).into());
    materialize(&mut state, &[c], &mut sink, NOW).unwrap();
    assert!(serde_json::to_string(&sink.workspace_creates[0])
        .unwrap()
        .contains(r#"\ud83d"#));
}

#[test]
fn force_sync_reports_missing_and_unavailable_without_mutating_state() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let result = force_sync(
        &mut state, "w1", "c1", true, None, &mut sink, NOW, "cir_test",
    )
    .unwrap();
    assert_eq!(result.outcome, "not_imported");
    assert_eq!(
        result.error.unwrap(),
        "This conversation was not imported from another app."
    );
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    let before = state.clone();
    let result = force_sync(
        &mut state, "w1", "c1", false, None, &mut sink, NOW, "cir_test",
    )
    .unwrap();
    assert_eq!(result.outcome, "source_unavailable");
    assert_eq!(
        result.error.unwrap(),
        "This source cannot re-read a single conversation on this machine."
    );
    assert_eq!(state, before);
    let result = force_sync(
        &mut state, "w1", "c1", true, None, &mut sink, NOW, "cir_test",
    )
    .unwrap();
    assert_eq!(
        result.error.unwrap(),
        "This conversation no longer exists in Claude Code."
    );
}

#[test]
fn force_sync_up_to_date_refreshes_source_path_without_a_run() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    let mut upstream = conversation("a", 1);
    upstream.source_path = Some("/moved.json".into());
    let result = force_sync(
        &mut state,
        "w1",
        "c1",
        true,
        Some(&upstream),
        &mut sink,
        "2027-01-01T00:00:00.000Z",
        "cir_test",
    )
    .unwrap();
    assert_eq!(result.outcome, "up_to_date");
    assert_eq!(
        record(&state, "claude-code:a").source_path.as_ref(),
        Some(&JsString::from("/moved.json"))
    );
    assert_eq!(record(&state, "claude-code:a").updated_at, NOW);
    assert!(state.history.is_empty());
}

#[test]
fn force_sync_fast_forward_records_run_and_provenance_counts_pending_upstream() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    state.sources.insert(
        "claude-code".into(),
        SourceState {
            last_sync_at: Some(NOW.into()),
        },
    );
    let upstream = conversation("a", 3);
    let provenance = resolve_provenance(&state, "w1", "c1", &mut sink, Some(&upstream), true)
        .unwrap()
        .unwrap();
    assert!(provenance.tracking);
    assert!(!provenance.has_local_messages);
    assert_eq!(provenance.pending_upstream_message_count, 2);
    assert_eq!(provenance.last_sync_at.as_deref(), Some(NOW));
    assert!(provenance.supports_force_sync);
    let result = force_sync(
        &mut state,
        "w1",
        "c1",
        true,
        Some(&upstream),
        &mut sink,
        NOW,
        "cir_test",
    )
    .unwrap();
    assert_eq!(
        (result.outcome.as_str(), result.messages_imported),
        ("fast_forwarded", 2)
    );
    assert_eq!(state.history.len(), 1);
    assert_eq!(sink.messages["c1"].len(), 3);
}

#[test]
fn force_sync_forks_and_released_provenance_keeps_local_copy_authoritative() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    let mut local = sink.messages["c1"][0].clone();
    local.id = "local".into();
    sink.messages.get_mut("c1").unwrap().push(local);
    let before = sink.messages["c1"].clone();
    let upstream = conversation("a", 2);
    let result = force_sync(
        &mut state,
        "w1",
        "c1",
        true,
        Some(&upstream),
        &mut sink,
        NOW,
        "cir_test",
    )
    .unwrap();
    assert_eq!(result.outcome, "forked");
    assert_eq!(result.forked_conversation_id.as_deref(), Some("c2"));
    assert_eq!(result.messages_imported, 2);
    assert_eq!(sink.messages["c1"], before);
    let released = resolve_provenance(&state, "w1", "c1", &mut sink, Some(&upstream), true)
        .unwrap()
        .unwrap();
    assert!(!released.tracking);
    assert!(released.has_local_messages);
    assert_eq!(released.pending_upstream_message_count, 0);
    assert!(!released.supports_force_sync);
    assert_eq!(released.tracking_conversation_id, "c2");
    let result = force_sync(
        &mut state,
        "w1",
        "c1",
        true,
        Some(&upstream),
        &mut sink,
        NOW,
        "cir_again",
    )
    .unwrap();
    assert_eq!(result.outcome, "released");
    assert_eq!(result.tracking_conversation_id, "c2");
    assert_eq!(state.history.len(), 1);
}

#[test]
fn sync_cursor_rescans_one_minute_and_save_snapshot_keeps_recent_eight_hundred_ids() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    assert_eq!(source_since_ms(&state, "claude-code"), None);
    state.sources.insert(
        "claude-code".into(),
        SourceState {
            last_sync_at: Some("1970-01-01T00:02:00.000Z".into()),
        },
    );
    assert_eq!(source_since_ms(&state, "claude-code"), Some(60_000.0));
    state
        .conversations
        .get_mut(&JsString::from("claude-code:a"))
        .unwrap()
        .imported_external_ids = (0..900).map(|i| format!("m{i}").into()).collect();
    let bounded = bounded_state(&state);
    assert_eq!(
        record(&bounded, "claude-code:a")
            .imported_external_ids
            .len(),
        800
    );
    assert_eq!(
        record(&bounded, "claude-code:a").imported_external_ids[0],
        "m100"
    );
    assert_eq!(
        record(&state, "claude-code:a").imported_external_ids.len(),
        900
    );
}

#[test]
fn expanded_js_date_range_sorts_oldest_first_and_preserves_cursor_overlap() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let mut future = conversation("future", 1);
    future.title = "future".into();
    future.updated_at = Some("+275760-09-13T00:00:00.000Z".into());
    let mut old = conversation("old", 1);
    old.title = "old".into();
    materialize(&mut state, &[future, old], &mut sink, NOW).unwrap();
    assert_eq!(sink.creates[0].title, "old");
    state.sources.insert(
        "claude-code".into(),
        SourceState {
            last_sync_at: Some("+275760-09-13T00:00:00.000Z".into()),
        },
    );
    assert_eq!(
        source_since_ms(&state, "claude-code"),
        Some(8_640_000_000_000_000.0 - 60_000.0)
    );
}

#[test]
fn source_run_advances_cursor_only_after_all_conversations_succeed() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let conversations = [conversation("a", 45)];
    sink.fail_append = Some(2);
    let failed = run_source(
        &mut state,
        "claude-code",
        "autosync",
        Ok(&conversations),
        &mut sink,
        NOW,
        "cir_failed",
    );
    assert_eq!(
        failed.error.as_ref().unwrap(),
        "claude-code:a: append failed"
    );
    assert!(!state.sources.contains_key("claude-code"));
    assert_eq!(state.history.len(), 1);
    sink.fail_append = None;
    let passed = run_source(
        &mut state,
        "claude-code",
        "manual",
        Ok(&conversations),
        &mut sink,
        NOW,
        "cir_passed",
    );
    assert_eq!(passed.messages_imported, 45);
    assert_eq!(
        state.sources["claude-code"].last_sync_at.as_deref(),
        Some(NOW)
    );
    assert_eq!(state.history[0].id, "cir_passed");
    let failed = run_source(
        &mut state,
        "claude-code",
        "manual",
        Err("source read failed".into()),
        &mut sink,
        "2027-01-01T00:00:00.000Z",
        "cir_read_failed",
    );
    assert_eq!(failed.error.unwrap(), "source read failed");
    assert_eq!(
        state.sources["claude-code"].last_sync_at.as_deref(),
        Some(NOW)
    );
}

#[test]
fn file_source_records_history_without_advancing_scan_cursor_and_bounds_fifty_runs() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let result = import_file_source(
        &mut state,
        "claude-code",
        "manual",
        &[conversation("a", 1)],
        &mut sink,
        NOW,
        "cir_file",
    )
    .unwrap();
    assert_eq!(result.conversations_imported, 1);
    assert!(state.sources.is_empty());
    assert_eq!(state.history.len(), 1);
    for i in 0..55 {
        run_source(
            &mut state,
            "claude-code",
            "manual",
            Ok(&[]),
            &mut sink,
            NOW,
            &format!("cir_{i}"),
        );
    }
    assert_eq!(state.history.len(), 50);
    assert_eq!(state.history[0].id, "cir_54");
    assert_eq!(state.history[49].id, "cir_5");
}

#[test]
fn empty_workspace_mapping_overwrites_in_place_like_js_falsy_check() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    state
        .workspaces
        .insert("claude-code:general".into(), "".into());
    state
        .workspaces
        .insert("codex:general".into(), "other".into());
    materialize(&mut state, &[conversation("a", 1)], &mut sink, NOW).unwrap();
    assert_eq!(
        state
            .workspaces
            .keys()
            .map(JsString::to_utf8_lossy)
            .collect::<Vec<_>>(),
        vec!["claude-code:general", "codex:general"]
    );
}

#[test]
fn empty_legacy_external_id_does_not_adopt_a_previous_mirror() {
    let (mut state, mut sink, mut upstream) = legacy_fixture();
    upstream.legacy_external_id = Some("".into());
    let result = materialize(&mut state, &[upstream], &mut sink, NOW).unwrap();
    assert_eq!(result.conversations_imported, 1);
    assert_eq!(state.conversations.len(), 2);
    assert_eq!(sink.conversations.len(), 2);
}

/// The source holds `total` messages and the copy follows it; then more arrive.
fn followed(total: usize) -> (ImportState, MemorySink) {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    materialize(&mut state, &[conversation("a", total)], &mut sink, NOW).unwrap();
    (state, sink)
}
fn sync_a(state: &mut ImportState, sink: &mut MemorySink, id: &str, count: usize) -> codevalanche_conversation_import::engine::SyncResult {
    force_sync(state, "w1", id, true, Some(&conversation("a", count)), sink, NOW, "cir_test").unwrap()
}
fn bodies(sink: &MemorySink, id: &str) -> Vec<JsString> {
    sink.messages[id].iter().map(|m| m.body.clone()).collect()
}
fn numbered(range: std::ops::Range<usize>) -> Vec<JsString> {
    range.map(|n| format!("message {n}").into()).collect()
}

#[test]
fn a_followed_conversation_takes_every_new_message_before_it_is_up_to_date() {
    for new in [99, 100, 101, 151, 1000] {
        let (mut state, mut sink) = followed(1);
        let upstream = conversation("a", 1 + new);
        let seen = resolve_provenance(&state, "w1", "c1", &mut sink, Some(&upstream), true).unwrap().unwrap();
        assert_eq!(seen.pending_upstream_message_count, new, "{new} counted");
        let first = sync_a(&mut state, &mut sink, "c1", 1 + new);
        assert_eq!((first.outcome.as_str(), first.messages_imported), ("fast_forwarded", new), "{new} new");
        assert_eq!(bodies(&sink, "c1"), numbered(0..1 + new), "{new} new, in order, once");
        assert_eq!(sync_a(&mut state, &mut sink, "c1", 1 + new).outcome, "up_to_date");
        // The automatic sync decides the same way.
        let (mut state, mut sink) = followed(1);
        let outcome = materialize(&mut state, &[upstream], &mut sink, NOW).unwrap();
        assert_eq!((outcome.conversations_updated, outcome.messages_imported), (1, new));
    }
}

#[test]
fn a_followed_conversation_never_reaches_back_past_its_first_import() {
    let (mut state, mut sink) = followed(500);
    assert_eq!(bodies(&sink, "c1"), numbered(400..500), "a first import keeps its limit");
    assert_eq!(sync_a(&mut state, &mut sink, "c1", 500).outcome, "up_to_date");
    assert_eq!(sync_a(&mut state, &mut sink, "c1", 651).messages_imported, 151);
    assert_eq!(bodies(&sink, "c1"), numbered(400..651));
    // A saved record forgets its oldest identities: they are not asked for again.
    assert_eq!(sync_a(&mut state, &mut sink, "c1", 1500).messages_imported, 849);
    let mut saved = bounded_state(&state);
    assert_eq!(sync_a(&mut saved, &mut sink, "c1", 1500).outcome, "up_to_date");
    assert_eq!(sync_a(&mut saved, &mut sink, "c1", 1700).messages_imported, 200);
    assert_eq!(bodies(&sink, "c1"), numbered(400..1700));
}

#[test]
fn messages_an_older_build_skipped_are_recovered_at_the_next_sync() {
    let (mut state, mut sink) = followed(152);
    // What the older build left: the first message, then the last hundred.
    let first = ImportMessage {
        id: codevalanche_conversation_import::message_id("claude-code", &JsString::from("a"), &JsString::from("m0"), 1, Some(2)),
        body: "message 0".into(),
        ..sink.messages["c1"][0].clone()
    };
    sink.messages.get_mut("c1").unwrap().insert(0, first);
    state.conversations.get_mut(&JsString::from("claude-code:a")).unwrap().imported_external_ids.insert(0, "m0".into());
    let healed = sync_a(&mut state, &mut sink, "c1", 152);
    assert_eq!((healed.outcome.as_str(), healed.messages_imported), ("fast_forwarded", 51));
    let mut all = bodies(&sink, "c1");
    all.sort();
    let mut expected = numbered(0..152);
    expected.sort();
    assert_eq!(all, expected);
    assert_eq!(sync_a(&mut state, &mut sink, "c1", 152).outcome, "up_to_date");
}

#[test]
fn an_interrupted_catch_up_resumes_without_a_gap_or_a_repeat() {
    let (mut state, mut sink) = followed(1);
    sink.chunks.clear();
    sink.fail_append = Some(4);
    let upstream = conversation("a", 152);
    assert!(force_sync(&mut state, "w1", "c1", true, Some(&upstream), &mut sink, NOW, "cir_test").is_err());
    assert_eq!(sink.messages["c1"].len(), 61, "three groups of twenty were written");
    sink.fail_append = None;
    assert_eq!(sync_a(&mut state, &mut sink, "c1", 152).outcome, "fast_forwarded");
    assert_eq!(bodies(&sink, "c1"), numbered(0..152));
    assert_eq!(sync_a(&mut state, &mut sink, "c1", 152).outcome, "up_to_date");
}

#[test]
fn a_copy_with_a_local_reply_continues_in_a_new_copy_without_a_gap() {
    let (mut state, mut sink) = followed(1);
    let local = ImportMessage { id: "local".into(), ..sink.messages["c1"][0].clone() };
    sink.messages.get_mut("c1").unwrap().push(local);
    let before = sink.messages["c1"].clone();
    let result = sync_a(&mut state, &mut sink, "c1", 152);
    assert_eq!((result.outcome.as_str(), result.messages_imported), ("forked", 151));
    assert_eq!(sink.messages["c1"], before);
    assert_eq!(bodies(&sink, "c2"), numbered(1..152), "everything the old copy misses");
    assert_eq!(sync_a(&mut state, &mut sink, "c2", 152).outcome, "up_to_date");
}

#[test]
fn a_source_with_new_identities_still_brings_everything_since_the_last_look() {
    let (mut state, mut sink) = followed(300);
    let mut upstream = conversation("a", 451);
    for (n, message) in upstream.messages.iter_mut().enumerate() {
        message.external_id = format!("rewritten-{n}").into();
        message.created_at = if n < 300 { "2026-10-28T11:00:00.000Z" } else { "2026-10-28T13:00:00.000Z" }.into();
    }
    let result = force_sync(&mut state, "w1", "c1", true, Some(&upstream), &mut sink, NOW, "cir_test").unwrap();
    assert_eq!(result.messages_imported, 151);
    assert_eq!(bodies(&sink, "c1").split_off(100), numbered(300..451));
}

/// A ChatGPT export of one conversation, `(id, parent)` in order, with `open` on screen.
fn tree(nodes: &[(&str, &str)], open: &str) -> ExternalConversation {
    let mapping: serde_json::Map<_, _> = nodes.iter().enumerate().map(|(step, (id, parent))| {
        let children: Vec<_> = nodes.iter().filter(|(_, p)| p == id).map(|(child, _)| child).collect();
        let role = if id.starts_with('p') || id.starts_with('q') { "user" } else { "assistant" };
        ((*id).to_owned(), serde_json::json!({"id":id,"parent":(!parent.is_empty()).then_some(parent),"children":children,
            "message":{"id":id,"author":{"role":role},"content":{"content_type":"text","parts":[id]},"create_time":1_700_000_000 + step}}))
    }).collect();
    let entry = serde_json::json!({"id":"C","title":"Colours","create_time":1_700_000_000,"mapping":mapping,"current_node":open});
    codevalanche_conversation_import::normalize_entry(&entry, 0.0).unwrap()
}
/// One question with two answers; the second one was continued.
const COLOURS: [(&str, &str); 5] = [("p", ""), ("a", "p"), ("b", "p"), ("q", "b"), ("r", "q")];

/// Imports each open message in turn, restarting the app in between.
fn import_open(state: &mut ImportState, sink: &mut MemorySink, nodes: &[(&str, &str)], open: &[&str]) -> Vec<(String, Vec<JsString>)> {
    open.iter().map(|leaf| {
        let outcome = materialize(state, &[tree(nodes, leaf)], sink, NOW).unwrap();
        assert_eq!(outcome.errors, Vec::<JsString>::new());
        *state = serde_json::from_str(&serde_json::to_string(&bounded_state(state)).unwrap()).unwrap();
        let current = record(state, "chatgpt-export:C").conversation_id.clone();
        let shown = bodies(sink, &current);
        (current, shown)
    }).collect()
}
fn shown(conversation: &str, messages: &[&str]) -> (String, Vec<JsString>) {
    (conversation.into(), messages.iter().map(|m| (*m).into()).collect())
}

#[test]
fn another_open_answer_gets_its_own_copy_and_going_back_finds_the_first() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let steps = import_open(&mut state, &mut sink, &COLOURS, &["a", "r", "a", "a", "r"]);
    let (first, second) = (shown("c1", &["p", "a"]), shown("c2", &["p", "b", "q", "r"]));
    assert_eq!(steps, [first.clone(), second.clone(), first.clone(), first, second]);
    assert_eq!(sink.conversations.len(), 2, "no copy is made twice");
    assert_eq!(sink.creates[1].forked_from_conversation_id.as_deref(), Some("c1"));
    // An answer written later goes to the copy of its own branch.
    let mut later = COLOURS.to_vec();
    later.extend([("q2", "a"), ("a2", "q2")]);
    assert_eq!(import_open(&mut state, &mut sink, &later, &["a2", "r"]),
        [shown("c1", &["p", "a", "q2", "a2"]), shown("c2", &["p", "b", "q", "r"])]);
}

#[test]
fn a_branch_that_only_grows_or_is_opened_earlier_stays_in_one_copy() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    let steps = import_open(&mut state, &mut sink, &COLOURS, &["p", "b", "r", "r", "b", "r"]);
    assert_eq!(steps[1], shown("c1", &["p", "b"]));
    assert!(steps[2..].iter().all(|step| *step == shown("c1", &["p", "b", "q", "r"])), "{steps:?}");
    assert_eq!(sink.conversations.len(), 1);
}

#[test]
fn another_branch_leaves_local_messages_where_the_person_wrote_them() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    import_open(&mut state, &mut sink, &COLOURS, &["a"]);
    let local = ImportMessage { id: "local".into(), body: "mine".into(), ..sink.messages["c1"][0].clone() };
    sink.messages.get_mut("c1").unwrap().push(local);
    let mine = shown("c1", &["p", "a", "mine"]);
    let steps = import_open(&mut state, &mut sink, &COLOURS, &["r", "a", "r"]);
    assert_eq!(steps, [shown("c2", &["p", "b", "q", "r"]), mine.clone(), shown("c2", &["p", "b", "q", "r"])]);
    // More of that branch: the person's copy is released, as for any other source.
    let mut later = COLOURS.to_vec();
    later.push(("q2", "a"));
    assert_eq!(import_open(&mut state, &mut sink, &later, &["q2", "r"]),
        [shown("c3", &["p", "a", "q2"]), shown("c2", &["p", "b", "q", "r"])]);
    assert_eq!(bodies(&sink, "c1"), mine.1);
    let found = |sink: &mut MemorySink, id: &str| resolve_provenance(&state, "w1", id, sink, None, false).unwrap().unwrap().tracking;
    assert_eq!([found(&mut sink, "c1"), found(&mut sink, "c2"), found(&mut sink, "c3")], [false, true, true]);
}

#[test]
fn a_copy_an_older_build_mixed_is_left_as_it_is_beside_a_clean_one() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    import_open(&mut state, &mut sink, &COLOURS, &["a"]);
    let mut mixed = tree(&COLOURS, "r");
    mixed.branches = None;
    materialize(&mut state, &[mixed], &mut sink, NOW).unwrap();
    let before = bodies(&sink, "c1");
    assert_eq!(before, ["p", "a", "b", "q", "r"]);
    let steps = import_open(&mut state, &mut sink, &COLOURS, &["r", "a", "r"]);
    assert_eq!(steps, [shown("c2", &["p", "b", "q", "r"]), shown("c3", &["p", "a"]), shown("c2", &["p", "b", "q", "r"])]);
    assert_eq!(bodies(&sink, "c1"), before);
}

/// A question answered twice, each answer continued by thirty messages.
fn long_branches() -> Vec<(&'static str, &'static str)> {
    let mut nodes = vec![("p", "")];
    for side in ["a", "b"] {
        let mut parent = "p";
        for n in 0..30 {
            let id: &'static str = Box::leak(format!("{side}{n}").into_boxed_str());
            nodes.push((id, parent));
            parent = id;
        }
    }
    nodes
}
fn whole_branch(side: &str) -> Vec<JsString> {
    std::iter::once("p".into()).chain((0..30).map(|n| format!("{side}{n}").into())).collect()
}

#[test]
fn an_import_cut_short_never_mixes_with_the_branch_opened_next() {
    let nodes = long_branches();
    // What was already imported when the import of the first branch was cut short.
    for already in [None, Some("p"), Some("b29")] {
        let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
        import_open(&mut state, &mut sink, &nodes, already.as_slice());
        sink.fail_append = Some(sink.chunks.len() + 2);
        let cut = materialize(&mut state, &[tree(&nodes, "a29")], &mut sink, NOW).unwrap();
        assert_eq!(cut.errors, ["chatgpt-export:C: append failed"], "{already:?}");
        sink.fail_append = None;
        let steps = import_open(&mut state, &mut sink, &nodes, &["b29", "a29", "b29", "a29"]);
        for (step, side) in steps.iter().zip(["b", "a", "b", "a"]) {
            assert_eq!(step.1, whole_branch(side), "after {already:?}");
        }
        assert_eq!((&steps[0].0, &steps[1].0), (&steps[2].0, &steps[3].0));
        assert_eq!(sink.conversations.len(), 2, "what was cut short is finished, not repeated: {already:?}");
    }
}

#[test]
fn a_branch_the_person_deleted_is_not_brought_back() {
    let (mut state, mut sink) = (ImportState::default(), MemorySink::default());
    import_open(&mut state, &mut sink, &COLOURS, &["a", "r"]);
    sink.deleted.insert("c1".into());
    materialize(&mut state, &[tree(&COLOURS, "a")], &mut sink, NOW).unwrap();
    assert_eq!(sink.conversations.len(), 2);
    assert_eq!(import_open(&mut state, &mut sink, &COLOURS, &["r"]), [shown("c2", &["p", "b", "q", "r"])]);
}

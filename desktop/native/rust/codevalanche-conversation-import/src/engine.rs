//! Pure import domain: callers supply storage, normalized input, state and clock.
use crate::{conversation_key, idempotency_key, is_import_message_id, message_id, title_from_text};
use crate::{sink::*, ExternalConversation, ExternalMessage, JsString, SourceBranches};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub struct ImportRecord {
    pub source_id: String,
    pub external_id: JsString,
    pub workspace_id: String,
    pub conversation_id: String,
    pub project_dir: Option<JsString>,
    pub source_path: Option<JsString>,
    pub generation: Option<u32>,
    pub identity_version: Option<u8>,
    pub imported_external_ids: Vec<JsString>,
    pub updated_at: String,
    pub released_conversation_ids: Option<Vec<String>>,
    /// The message this copy was opened for, when another branch had one first.
    pub branch: Option<JsString>,
    /// The copies of the other branches, kept for the day one is open again.
    pub branches: Option<Vec<ImportRecord>>,
    field_order: Vec<String>,
}
#[path = "engine_branches.rs"]
mod branches;
use branches::Mirror;
#[path = "engine_record.rs"]
mod record_serialization;
impl ImportRecord {
    fn touch_fields(&mut self, keys: &[&str]) {
        for key in keys {
            if !self.field_order.iter().any(|k| k == key) {
                self.field_order.push((*key).into());
            }
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceState {
    pub last_sync_at: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutosyncState {
    pub enabled: bool,
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportState {
    pub version: u8,
    pub autosync: AutosyncState,
    pub sources: IndexMap<String, SourceState>,
    #[serde(with = "crate::js_string::ordered_map")]
    pub conversations: IndexMap<JsString, ImportRecord>,
    #[serde(with = "crate::js_string::ordered_map")]
    pub workspaces: IndexMap<JsString, String>,
    pub history: Vec<ImportRun>,
}
impl Default for ImportState {
    fn default() -> Self {
        Self {
            version: 1,
            autosync: Default::default(),
            sources: Default::default(),
            conversations: Default::default(),
            workspaces: Default::default(),
            history: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    pub conversations_imported: usize,
    pub conversations_updated: usize,
    pub messages_imported: usize,
    pub conversations_forked: usize,
    pub errors: Vec<JsString>,
    /// Something was left for another account: no failure, but the next sync
    /// must look at the same sessions again.
    #[serde(skip)]
    pub waiting: bool,
}
#[path = "engine_sync.rs"]
mod sync;
pub use sync::*;

/// A global legacy-identity ambiguity is an error before any write. Individual
/// sink failures are collected so independent conversations can still import.
pub fn materialize(
    state: &mut ImportState,
    conversations: &[ExternalConversation],
    sink: &mut impl ImportSink,
    now: &str,
) -> Result<ImportOutcome, String> {
    let mut ordered: Vec<_> = conversations.iter().collect();
    ordered.sort_by_key(|c| timestamp(c.updated_at.as_deref()));
    let adoptions = resolve_legacy_adoptions(state, &ordered, sink)?;
    let mut outcome = ImportOutcome::default();
    for (index, conversation) in ordered.into_iter().enumerate() {
        if conversation.messages.is_empty() {
            continue;
        }
        if let Err(error) = materialize_one(
            state,
            conversation,
            sink,
            now,
            adoptions.get(&index),
            &mut outcome,
        ) {
            let mut message = JsString::from(format!("{}:", conversation.source_id));
            message.push(&conversation.external_id);
            message.push_str(&format!(": {error}"));
            outcome.errors.push(message);
        }
    }
    Ok(outcome)
}

fn timestamp(value: Option<&str>) -> i64 {
    value.and_then(parse_date_ms).unwrap_or(0)
}
#[path = "engine_date.rs"]
mod date;
use date::parse_date_ms;

fn resolve_legacy_adoptions(
    state: &ImportState,
    conversations: &[&ExternalConversation],
    sink: &mut impl ImportSink,
) -> Result<HashMap<usize, JsString>, String> {
    let legacy: Vec<_> = state
        .conversations
        .iter()
        .filter(|(_, r)| {
            r.source_id == "chatgpt-export"
                && r.identity_version != Some(2)
                && is_legacy_hash(&r.external_id)
        })
        .collect();
    let mut adoptions = HashMap::new();
    let mut claimed = HashMap::new();
    for (index, conversation) in conversations.iter().enumerate() {
        if conversation.source_id != "chatgpt-export"
            || conversation
                .legacy_external_id
                .as_deref()
                .is_none_or(str::is_empty)
        {
            continue;
        }
        let key = conversation_key(&conversation.source_id, &conversation.external_id);
        if state.conversations.contains_key(&key) {
            continue;
        }
        if state.conversations.values().any(|r| {
            r.source_id == "chatgpt-export"
                && r.identity_version == Some(2)
                && conversation
                    .messages
                    .iter()
                    .any(|m| r.imported_external_ids.contains(&m.external_id))
        }) {
            return Err("ChatGPT source tree identity changed; existing conversations were left unchanged. Re-import an export retaining the original tree anchors.".into());
        }
        let mut candidates = Vec::new();
        for (old_key, record) in &legacy {
            let shared: Vec<_> = conversation
                .messages
                .iter()
                .filter(|m| record.imported_external_ids.contains(&m.external_id))
                .collect();
            if shared.is_empty() {
                continue;
            }
            let stored = sink.list_messages(&record.workspace_id, &record.conversation_id)?;
            let matches = shared.iter().any(|m| {
                stored.iter().any(|row| {
                    row.id
                        == message_id(
                            &record.source_id,
                            &record.external_id,
                            &m.external_id,
                            record.generation.unwrap_or(1),
                            Some(1),
                        )
                        && row.body == m.text
                        && row.role == m.role
                })
            });
            if !matches {
                return Err("ChatGPT legacy identity is ambiguous; existing conversations were left unchanged.".into());
            }
            let tree_ids: HashSet<_> = conversation
                .identity_message_ids
                .as_ref()
                .map(|ids| ids.iter().collect())
                .unwrap_or_else(|| {
                    conversation
                        .messages
                        .iter()
                        .map(|m| &m.external_id)
                        .collect()
                });
            if record
                .imported_external_ids
                .iter()
                .any(|id| !tree_ids.contains(id))
            {
                return Err("ChatGPT legacy conversation contains multiple source trees or this export is incomplete; existing conversations were left unchanged.".into());
            }
            candidates.push((*old_key).clone());
        }
        if candidates.len() > 1 {
            return Err("Multiple legacy ChatGPT conversations match this export; existing conversations were left unchanged.".into());
        }
        if let Some(old_key) = candidates.pop() {
            if claimed
                .get(&old_key)
                .is_some_and(|previous| previous != &conversation.external_id)
            {
                return Err("A legacy ChatGPT conversation contains multiple source trees; existing conversations were left unchanged.".into());
            }
            claimed.insert(old_key.clone(), conversation.external_id.clone());
            adoptions.insert(index, old_key);
        }
    }
    if legacy.iter().any(|(key, _)| !claimed.contains_key(*key))
        && conversations.iter().enumerate().any(|(i, c)| {
            c.legacy_external_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
                && !state
                    .conversations
                    .contains_key(&conversation_key(&c.source_id, &c.external_id))
                && !adoptions.contains_key(&i)
        })
    {
        return Err("ChatGPT export has unresolved legacy identities; re-import the original full export before importing new no-ID conversations.".into());
    }
    Ok(adoptions)
}

fn is_legacy_hash(id: &JsString) -> bool {
    id.units().len() == 40 && id.units().iter().all(|u| matches!(*u, 48..=57 | 97..=102))
}

fn materialize_one(
    state: &mut ImportState,
    conversation: &ExternalConversation,
    sink: &mut impl ImportSink,
    now: &str,
    legacy_key: Option<&JsString>,
    outcome: &mut ImportOutcome,
) -> Result<(), String> {
    let key = conversation_key(&conversation.source_id, &conversation.external_id);
    let mut existing = state
        .conversations
        .get(&key)
        .or_else(|| legacy_key.and_then(|key| state.conversations.get(key)))
        .cloned();
    if let Some(record) = existing.as_mut().filter(|_| legacy_key.is_some()) {
        record.external_id = conversation.external_id.clone();
        record.identity_version = Some(2);
        record.touch_fields(&["identityVersion"]);
    }
    let workspace_id = if let Some(record) = &existing {
        record.workspace_id.clone()
    } else {
        resolve_workspace(state, conversation, sink)?
    };
    if existing.is_some() && sink.waits_for_another_account(&workspace_id) {
        outcome.waiting = true;
        return Ok(());
    }
    let mut others = Vec::new();
    if let Some(tree) = &conversation.branches {
        if let Some(current) = existing.take() {
            match branches::choose(conversation, tree, current, sink)? {
                Ok(copy) => existing = Some(copy),
                Err(copies) => others = copies,
            }
        }
    }
    if let Some(record) = existing.as_ref().or(others.first()) {
        // Keep this source eligible for retry when presence cannot be verified.
        if !sink.conversation_live(&workspace_id, &record.conversation_id)? {
            return Ok(());
        }
    }
    let version = existing
        .as_ref()
        .map(|r| r.identity_version.unwrap_or(1))
        .unwrap_or(2);
    let generation = existing.as_ref().and_then(|r| r.generation).unwrap_or(1);
    let mut pending = match others.first() {
        Some(record) => fork_messages(conversation, record),
        None => select_pending(conversation, existing.as_ref()),
    };
    let already_claimed = if let Some(record) = existing.as_ref().filter(|_| !pending.is_empty()) {
        assert_exclusive(state, &key, legacy_key, record)?;
        has_local_messages(sink, &workspace_id, &record.conversation_id)?
    } else {
        false
    };
    let (conversation_id, branch, imported_external_ids) = if let Some(record) = &existing {
        (record.conversation_id.clone(), record.branch.clone(), record.imported_external_ids.clone())
    } else {
        let opened = branches::open(conversation, &workspace_id, &others, sink, now)?;
        pending.retain(|m| !opened.held.contains(&m.external_id));
        (opened.conversation_id, opened.branch, opened.held)
    };
    let mut next = ImportRecord {
        source_id: conversation.source_id.clone(),
        external_id: conversation.external_id.clone(),
        workspace_id,
        conversation_id,
        project_dir: conversation.project_dir.clone(),
        source_path: conversation
            .source_path
            .clone()
            .or_else(|| existing.as_ref().and_then(|r| r.source_path.clone())),
        generation: Some(generation),
        identity_version: if version == 2 {
            Some(2)
        } else {
            existing.as_ref().and_then(|r| r.identity_version)
        },
        imported_external_ids,
        updated_at: now.into(),
        released_conversation_ids: existing
            .as_ref()
            .and_then(|r| r.released_conversation_ids.clone()),
        branch,
        branches: existing.as_ref().and_then(|r| r.branches.clone()),
        field_order: existing
            .as_ref()
            .map(|r| r.field_order.clone())
            .unwrap_or_default(),
    };
    next.touch_fields(&[
        "sourceId",
        "externalId",
        "workspaceId",
        "conversationId",
        "projectDir",
        "sourcePath",
        "generation",
    ]);
    if version == 2 {
        next.touch_fields(&["identityVersion"]);
    }
    next.touch_fields(&["importedExternalIds", "updatedAt"]);
    if next.branch.is_some() {
        next.touch_fields(&["branch"]);
    }
    let new_branch = !others.is_empty();
    next.keep_branches(others);
    let appended = if already_claimed {
        UpstreamAppend {
            external_ids: Vec::new(),
            mirror_claimed: true,
        }
    } else {
        append_upstream(
            sink,
            &next.mirror(&conversation.external_id),
            conversation,
            &pending,
            existing.as_ref(),
        )?
    };
    if appended.mirror_claimed {
        let origin = existing.as_ref().unwrap_or(&next);
        let (_, _, forked) = fork_upstream(state, &key, origin, conversation, sink, now)?;
        outcome.conversations_forked += 1;
        outcome.messages_imported += forked.len();
    } else {
        let count = appended.external_ids.len();
        next.imported_external_ids.extend(appended.external_ids);
        state.conversations.insert(key.clone(), next);
        if new_branch {
            outcome.conversations_forked += 1;
        } else if existing.is_none() {
            outcome.conversations_imported += 1;
        } else if count > 0 {
            outcome.conversations_updated += 1;
        }
        outcome.messages_imported += count;
    }
    if let Some(old) = legacy_key.filter(|old| **old != key) {
        state.conversations.shift_remove(old);
    }
    Ok(())
}

/// A first import takes this many of the newest messages; Settings says so.
const FIRST_IMPORT_MESSAGES: usize = 100;
/// The most message identities a saved record keeps, newest last.
const SAVED_MESSAGE_IDS: usize = 800;

/// What the source has and this copy does not. A copy that already follows the
/// source takes everything written since, however much, and also what an older
/// build skipped between two syncs; only a first import is limited.
pub fn select_pending<'a>(
    conversation: &'a ExternalConversation,
    record: Option<&ImportRecord>,
) -> Vec<&'a ExternalMessage> {
    let mut already: HashSet<_> = record
        .map(|r| r.imported_external_ids.iter().collect())
        .unwrap_or_default();
    let messages = &conversation.messages;
    // Older Codex readers saved either member of a pair. Project those
    // anchors onto the current read without changing the saved identities.
    if conversation.source_id == "codex" && !already.is_empty() {
        for message in messages {
            if message.paired_external_id.as_ref().is_some_and(|id| already.contains(id)) {
                already.insert(&message.external_id);
            }
        }
    }
    let newest = messages.len().saturating_sub(FIRST_IMPORT_MESSAGES);
    let start = record
        .and_then(|r| followed_from(messages, r, &already))
        .map_or(newest, |from| from.min(newest));
    messages[start..]
        .iter()
        .filter(|m| !trim_js(&m.text).is_empty() && !already.contains(&m.external_id))
        .collect()
}

/// Where the part of the source this copy follows begins. None: nothing was
/// taken from it yet.
fn followed_from(
    messages: &[ExternalMessage],
    record: &ImportRecord,
    already: &HashSet<&JsString>,
) -> Option<usize> {
    if already.is_empty() {
        return None;
    }
    let known = |m: &ExternalMessage| already.contains(&m.external_id);
    let Some(last) = messages.iter().rposition(known) else {
        // The source rewrote its identities: what it dates after the last look
        // is certainly missing here.
        let looked = parse_date_ms(&record.updated_at)?;
        return messages
            .iter()
            .position(|m| parse_date_ms(&m.created_at).is_some_and(|at| at >= looked));
    };
    // A full list has lost its oldest identities, so a message it does not name
    // before the last known one may well be here already.
    if record.imported_external_ids.len() >= SAVED_MESSAGE_IDS {
        return Some(last + 1);
    }
    messages.iter().position(known)
}

/// Cursor dates no message: its reader spreads them over the whole chat, so one
/// written after the last look can carry an older date than those already here.
/// Such messages are dated no earlier than that look, which keeps their order.
fn written_since<'a>(
    conversation: &'a ExternalConversation,
    record: &'a ImportRecord,
) -> Option<(&'a [ExternalMessage], &'a str)> {
    if conversation.source_id != "cursor" {
        return None;
    }
    let known: HashSet<_> = record.imported_external_ids.iter().collect();
    let last = conversation.messages.iter().rposition(|m| known.contains(&m.external_id))?;
    Some((&conversation.messages[last + 1..], &record.updated_at))
}

struct UpstreamAppend {
    external_ids: Vec<JsString>,
    mirror_claimed: bool,
}

fn append_upstream(
    sink: &mut impl ImportSink,
    mirror: &Mirror,
    conversation: &ExternalConversation,
    messages: &[&ExternalMessage],
    follows: Option<&ImportRecord>,
) -> Result<UpstreamAppend, String> {
    let written_since = follows.and_then(|record| written_since(conversation, record));
    let mut appended = Vec::new();
    for chunk in messages.chunks(20) {
        let rows: Vec<_> = chunk
            .iter()
            .map(|m| ImportMessage {
                id: mirror.message_id(&conversation.source_id, &m.external_id),
                conversation_id: mirror.conversation_id.into(),
                role: m.role.clone(),
                title: if m.role == "user" {
                    let title = title_from_text(&m.text);
                    if title.is_empty() {
                        "You".into()
                    } else {
                        title
                    }
                } else {
                    "Assistant turn".into()
                },
                body: m.text.clone(),
                created_at: match written_since {
                    Some((newer, looked))
                        if newer.iter().any(|n| std::ptr::eq(n, *m))
                            && parse_date_ms(&m.created_at) < parse_date_ms(looked) => looked.into(),
                    _ => m.created_at.clone(),
                },
                model_id: m.model.clone().unwrap_or_default(),
            })
            .collect();
        if sink.append_messages(mirror.workspace_id, mirror.conversation_id, &rows)? == ImportAppend::MirrorClaimed {
            return Ok(UpstreamAppend {
                external_ids: appended,
                mirror_claimed: true,
            });
        }
        appended.extend(chunk.iter().map(|m| m.external_id.clone()));
    }
    Ok(UpstreamAppend {
        external_ids: appended,
        mirror_claimed: false,
    })
}

pub fn has_local_messages(
    sink: &mut impl ImportSink,
    workspace_id: &str,
    conversation_id: &str,
) -> Result<bool, String> {
    Ok(sink
        .list_messages(workspace_id, conversation_id)?
        .iter()
        .any(|m| !is_import_message_id(&m.id)))
}

const SHARED_MIRROR: &str = "Cannot append to a shared legacy import mirror; existing conversations were left unchanged.";

fn assert_exclusive(
    state: &ImportState,
    key: &JsString,
    legacy_key: Option<&JsString>,
    record: &ImportRecord,
) -> Result<(), String> {
    if state.conversations.iter().any(|(other_key, other)| {
        other_key != key
            && Some(other_key) != legacy_key
            && other.workspace_id == record.workspace_id
            && other.conversation_id == record.conversation_id
    }) {
        return Err(SHARED_MIRROR.into());
    }
    Ok(())
}

fn resolve_workspace(
    state: &mut ImportState,
    conversation: &ExternalConversation,
    sink: &mut impl ImportSink,
) -> Result<String, String> {
    let mut key = workspace_key(&conversation.source_id, conversation.project_dir.as_ref());
    // Two accounts on one computer each keep their own project for a folder. The
    // first one has the plain key, as every build wrote it.
    let own = sink.account().map(|account| {
        let mut own = key.clone();
        own.push(&JsString::from(format!("\n{account}")));
        own
    });
    for known in own.iter().chain([&key]) {
        if let Some(id) = state.workspaces.get(known).filter(|id| !id.is_empty()) {
            if sink.workspace_exists(id)? {
                return Ok(id.clone());
            }
        }
    }
    if state.workspaces.get(&key).is_some_and(|id| !id.is_empty()) {
        match own {
            Some(own) => key = own,
            None => {
                state.workspaces.shift_remove(&key);
            }
        }
    }
    let suffix = conversation
        .project_dir
        .as_ref()
        .map(project_basename)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "General".into());
    let mut name = JsString::from(format!("{} — ", source_label(&conversation.source_id)));
    name.push(&suffix);
    let name = slice_js(&name, 120);
    let id = sink.create_workspace(&CreateWorkspace {
        name,
        template_id: "general_code_project".into(),
    })?;
    state.workspaces.insert(key, id.clone());
    Ok(id)
}

pub fn workspace_key(source: &str, project_dir: Option<&JsString>) -> JsString {
    let normalized = project_dir
        .filter(|p| !p.is_empty())
        .map(|path| {
            let end = path
                .units()
                .iter()
                .rposition(|&unit| unit != 47 && unit != 92)
                .map_or(0, |index| index + 1);
            path.slice(0, end).to_lowercase()
        })
        .unwrap_or_else(|| "general".into());
    let mut key = JsString::from(format!("{source}:"));
    key.push(&normalized);
    key
}

#[cfg(windows)]
fn project_basename(path: &JsString) -> JsString {
    basename_units(path, true)
}
#[cfg(not(windows))]
fn project_basename(path: &JsString) -> JsString {
    basename_units(path, false)
}
fn basename_units(path: &JsString, windows: bool) -> JsString {
    let units = path.units();
    let drive =
        windows && units.len() >= 2 && matches!(units[0], 65..=90 | 97..=122) && units[1] == 58;
    let start = if drive { 2 } else { 0 };
    let separator = |unit: u16| unit == 47 || (windows && unit == 92);
    let end = units[start..]
        .iter()
        .rposition(|&unit| !separator(unit))
        .map_or(start, |index| start + index + 1);
    let begin = units[start..end]
        .iter()
        .rposition(|&unit| separator(unit))
        .map_or(start, |index| start + index + 1);
    path.slice(begin, end)
}

fn imported_title(conversation: &ExternalConversation) -> JsString {
    let title = trim_js(&conversation.title);
    if !title.is_empty() {
        return title;
    }
    let title = conversation
        .messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| title_from_text(&m.text))
        .unwrap_or_default();
    if title.is_empty() {
        "Imported conversation".into()
    } else {
        title
    }
}

fn source_label(source: &str) -> &str {
    match source {
        "claude-code" => "Claude Code",
        "codex" => "Codex / ChatGPT Desktop",
        "cursor" => "Cursor",
        "chatgpt-export" => "ChatGPT export",
        "zcode" => "ZCode",
        other => other,
    }
}

/// The new copy starts with the newest messages, reaching back to the first one
/// the old copy misses.
fn fork_messages<'a>(
    upstream: &'a ExternalConversation,
    record: &ImportRecord,
) -> Vec<&'a ExternalMessage> {
    let newest = select_pending(upstream, None);
    let Some(first) = select_pending(upstream, Some(record)).first().copied() else {
        return newest;
    };
    let whole: Vec<_> = upstream
        .messages
        .iter()
        .skip_while(|m| !std::ptr::eq(*m, first))
        .filter(|m| !trim_js(&m.text).is_empty())
        .collect();
    if whole.len() > newest.len() { whole } else { newest }
}

fn synced_title(upstream: &ExternalConversation, now: &str) -> JsString {
    let mut title = imported_title(upstream).units().to_vec();
    title.extend(format!(" (synced {})", now.get(..10).unwrap_or(now)).encode_utf16());
    slice_js(&JsString::from_units(title), 120)
}

fn fork_upstream(
    state: &mut ImportState,
    key: &JsString,
    record: &ImportRecord,
    upstream: &ExternalConversation,
    sink: &mut impl ImportSink,
    now: &str,
) -> Result<(String, JsString, Vec<JsString>), String> {
    let identity = branches::identity(&upstream.external_id, record.branch.as_ref());
    let mut generation = record.generation.unwrap_or(1);
    let fork = loop {
        generation = generation.checked_add(1).ok_or("Import generation overflow")?;
        let fork = sink.create_conversation(&CreateConversation {
            workspace_id: record.workspace_id.clone(),
            title: synced_title(upstream, now),
            idempotency_key: idempotency_key(&record.source_id, &identity, generation, None),
            forked_from_conversation_id: Some(record.conversation_id.clone()),
            forked_at: Some(now.into()),
        })?;
        let mirror = Mirror {
            workspace_id: &record.workspace_id,
            conversation_id: &fork.id,
            identity: identity.clone(),
            generation,
            version: None,
        };
        if !branches::holds_another(upstream, &mirror, sink)? {
            break fork;
        }
    };
    let mirror = Mirror {
        workspace_id: &record.workspace_id,
        conversation_id: &fork.id,
        identity,
        generation,
        version: None,
    };
    let appended = append_upstream(
        sink,
        &mirror,
        upstream,
        &fork_messages(upstream, record),
        None,
    )?.external_ids;
    let mut next = record.clone();
    next.conversation_id = fork.id.clone();
    next.external_id = upstream.external_id.clone();
    next.source_path = upstream
        .source_path
        .clone()
        .or_else(|| record.source_path.clone());
    next.generation = Some(generation);
    next.identity_version = Some(2);
    next.imported_external_ids = appended.clone();
    let mut released = record.released_conversation_ids.clone().unwrap_or_default();
    released.push(record.conversation_id.clone());
    next.released_conversation_ids = Some(released);
    next.updated_at = now.into();
    next.touch_fields(&[
        "conversationId",
        "externalId",
        "sourcePath",
        "generation",
        "identityVersion",
        "importedExternalIds",
        "releasedConversationIds",
        "updatedAt",
    ]);
    state.conversations.insert(key.clone(), next);
    Ok((fork.id, fork.title, appended))
}

fn js_whitespace(unit: u16) -> bool {
    matches!(unit, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}
fn trim_js(value: &JsString) -> JsString {
    let units = value.units();
    let start = units
        .iter()
        .position(|u| !js_whitespace(*u))
        .unwrap_or(units.len());
    let end = units
        .iter()
        .rposition(|u| !js_whitespace(*u))
        .map(|i| i + 1)
        .unwrap_or(start);
    JsString::from_units(units[start..end].to_vec())
}
fn slice_js(value: &JsString, len: usize) -> JsString {
    JsString::from_units(value.units()[..value.len().min(len)].to_vec())
}

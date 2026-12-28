//! Conversation summary ledger. Reads never materialize a default conversation.
use crate::messages::{self, Message};
use crate::{Context, Error, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use codevalanche_conversation_import::{
    sink::{CreateConversation, CreatedConversation},
    JsString,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeSet, HashSet},
    path::Path,
};
pub(crate) mod preference;
mod archived_with_project;
mod row_time;
mod schema;
mod read_mark;
mod recap;
mod recap_apply;
mod titles;
mod summary_serde;
pub(crate) mod listing;
use schema::{metadata_null, metadata_string};
pub use read_mark::mark_read_through_last_activity;
pub use recap::{reply_recap, REPLY_RECAP_MAX};
pub use recap_apply::apply_reply_recap;
pub use titles::{apply_generated_title, auto_title, create_internal_voice, title_from_prompt};
type RawMetadata = indexmap::IndexMap<String, JsString>;
type MetadataPatch = indexmap::IndexMap<String, Option<JsString>>;
pub(crate) struct ListReadConfirmation {
    pub revision: String,
    pub storage_stamp: String,
    transcript_index: Option<(std::path::PathBuf, String, String)>,
}

struct ListReadPreimage<'a> {
    expected: &'a str,
    deleted: &'a BTreeSet<String>,
    tombstone_stamp: &'a str,
}
const STRING_METADATA: &[(&str, usize)] = &[
    ("lastRunId", usize::MAX),
    ("lastActivityId", 96),
    ("lastActivityOrder", 160),
    ("modelId", usize::MAX),
    ("reasoningEffort", 64),
    ("permissionMode", 256),
    ("internalVoiceParentConversationId", 96),
    ("forkedFromConversationId", usize::MAX),
    ("forkedFromRunId", usize::MAX),
    ("forkedFromMessageId", usize::MAX),
];
#[derive(Clone, Debug)]
struct Summary {
    id: String,
    workspace_id: String,
    title: JsString,
    rest: Map<String, Value>,
    /// A raw string has exactly one authority; its key is absent from `rest`.
    raw_metadata: RawMetadata,
    /// Keep metadata in its existing normalized serialization position.
    rest_order: Vec<String>,
    /// P08 (execution 36): fields a newer build wrote that this one does not know. They are written
    /// back unchanged, so a rollback and a later update again do not lose that build's data.
    unknown: Vec<(String, Box<serde_json::value::RawValue>)>,
}
fn apply_metadata(row: &mut Summary, patch: &MetadataPatch) {
    for (key, value) in patch {
        let value = value
            .as_ref()
            .map(|text| {
                if key == "reasoningEffort" {
                    text.clone()
                } else {
                    text.trim()
                }
            })
            .filter(|s| !s.is_empty());
        row.raw_metadata.shift_remove(key);
        match value {
            Some(text) => match String::from_utf16(text.units()) {
                Ok(text) => {
                    row.rest.insert(key.clone(), Value::String(text));
                }
                Err(_) => {
                    row.rest.shift_remove(key);
                    row.raw_metadata.insert(key.clone(), text);
                }
            },
            None => {
                row.rest.insert(key.clone(), Value::Null);
            }
        }
    }
}
fn take_metadata(
    fields: &mut indexmap::IndexMap<String, Box<serde_json::value::RawValue>>,
    keys: &[&str],
) -> Result<MetadataPatch> {
    let mut patch = MetadataPatch::new();
    for &key in keys {
        if let Some(value) = fields.shift_remove(key) {
            let text = if value.get() == "null" {
                None
            } else {
                Some(serde_json::from_str(value.get())?)
            };
            patch.insert(key.into(), text);
        }
    }
    Ok(patch)
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    workspace_id: String,
    conversations: Vec<Summary>,
}
/// The summary's zod schema: string limits count code points.
fn normalize(mut row: Summary) -> Result<Summary> {
    if row.id.is_empty()
        || row.id.encode_utf16().count() > crate::imports::wire::CHAT_UTF16
        || row.workspace_id.is_empty()
        || row.title.is_empty()
        || row.title.code_points() > 120
    {
        return Err(messages::fail("conversation_summary_invalid"));
    }
    let old = std::mem::take(&mut row.rest);
    let mut map = Map::new();
    if let Some(source) = old.get("titleSource") {
        if !matches!(
            source.as_str(),
            Some("default" | "prompt" | "user" | "generated")
        ) {
            return Err(messages::fail("conversation_title_source_invalid"));
        }
        map.insert("titleSource".into(), source.clone());
    }
    schema::shape(&old, &mut map)?;
    for k in ["createdAt", "updatedAt"] {
        if map[k]
            .as_str()
            .is_none_or(|s| chrono::DateTime::parse_from_rfc3339(s).is_err())
        {
            return Err(messages::fail("conversation_summary_invalid"));
        }
    }
    for k in ["readAt", "deletedAt", "forkedAt"] {
        if !map[k].is_null()
            && map[k]
                .as_str()
                .is_none_or(|s| chrono::DateTime::parse_from_rfc3339(s).is_err())
        {
            return Err(messages::fail("conversation_summary_invalid"));
        }
    }
    if !map["pinned"].is_boolean() || !map["archived"].is_boolean() || !map["lastRunFailed"].is_boolean() {
        return Err(messages::fail("conversation_summary_invalid"));
    }
    if !map["reasoningEffort"].is_null()
        && map["reasoningEffort"]
            .as_str()
            .is_none_or(|s| s.is_empty() || s.chars().count() > 64)
    {
        return Err(messages::fail("conversation_summary_invalid"));
    }
    if !map.contains_key("titleSource") {
        map.insert(
            "titleSource".into(),
            json!(if row.title == "New conversation" {
                "default"
            } else {
                "user"
            }),
        );
    }
    schema::rest(&mut map)?;
    schema::raw_metadata(&row.raw_metadata)?;
    row.rest_order = map.keys().cloned().collect();
    for key in row.raw_metadata.keys() {
        map.shift_remove(key);
    }
    row.rest = map;
    Ok(row)
}
fn read(root: &Path, wid: &str) -> Result<Vec<Summary>> {
    read_index(root, wid, false).map(|(rows, _)| rows)
}
fn read_index(root: &Path, wid: &str, hash: bool) -> Result<(Vec<Summary>, Option<String>)> {
    let file = messages::path(root, ".creator/conversations.json", false)?;
    let bytes = read_bytes(&file)?;
    let fingerprint = hash.then(|| messages::journal::hash(&bytes));
    Ok((decode_index(&bytes, wid)?, fingerprint))
}

fn read_bytes(file: &Path) -> Result<Vec<u8>> {
    let bytes = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.into()),
    };
    #[cfg(test)]
    listing_tests::observe_read(bytes.len());
    Ok(bytes)
}

fn decode_index(bytes: &[u8], wid: &str) -> Result<Vec<Summary>> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(Vec::new());
    }
    let doc: Document = serde_json::from_slice(bytes)?;
    if doc.workspace_id != wid {
        return Err(messages::fail("conversation_ledger_workspace_mismatch"));
    }
    doc.conversations.into_iter().map(normalize).collect()
}

/// Both authorities used by the complete conversation list. Its token is scoped
/// to the same project and account as the authorized list and PATCH.
fn list_revision(ctx: &Context, wid: &str, deleted: &BTreeSet<String>, index_hash: &str) -> Result<String> {
    Ok(messages::journal::hash(serde_json::to_vec(&(
        1, &ctx.projects.tenant_id, &ctx.projects.owner_id, wid, deleted, index_hash,
    ))?))
}

fn mutate<T>(
    ctx: &Context,
    wid: &str,
    run: impl FnOnce(&mut Vec<Summary>, &Value) -> Result<T>,
) -> Result<T> {
    mutate_with_list_revision(ctx, wid, None, run).map(|(result, _)| result)
}

fn mutate_with_list_revision<T>(
    ctx: &Context,
    wid: &str,
    previous: Option<ListReadPreimage<'_>>,
    run: impl FnOnce(&mut Vec<Summary>, &Value) -> Result<T>,
) -> Result<(T, Option<ListReadConfirmation>)> {
    let workspace = ctx.workspace(wid, "workspace.read")?;
    let root = ctx.projects.metadata_root(&workspace)?;
    let lease = codevalanche_projects::files::lease::DirectoryLease::conversation_list(&ctx.projects, &root)?;
    let index_path = root.join(".creator/conversations.json");
    let fingerprint = || codevalanche_projects::fs::verified_file_revision(&index_path).ok().flatten();
    let before_index = previous.as_ref().and_then(|_| fingerprint());
    let (mut rows, index_hash) = read_index(&root, wid, previous.is_some())?;
    let matched = if let (Some(previous), Some(index_hash)) = (previous, index_hash) {
        (list_revision(ctx, wid, previous.deleted, &index_hash)? == previous.expected).then_some(previous)
    } else {
        None
    };
    let result = run(&mut rows, &workspace)?;
    let count = rows.len();
    let mut unique = rows.into_iter().map(normalize).collect::<Result<Vec<_>>>()?;
    // Keep the last value for each ID, at its last position in the ledger.
    let mut seen = HashSet::with_capacity(count);
    unique.reverse();
    unique.retain(|row| seen.insert(row.id.clone()));
    unique.reverse();
    let matched = matched.filter(|_| unique.len() == count);
    let document = Document { workspace_id: wid.into(), conversations: unique };
    let file = messages::path(&root, ".creator/conversations.json", true)?;
    let confirmation = if let Some(previous) = matched {
        // Hash the bytes already produced by this write. There is no second
        // open, decode, ordering, or serialization of the conversation list.
        let mut bytes = serde_json::to_vec_pretty(&document)?;
        bytes.push(b'\n');
        let revision = list_revision(ctx, wid, previous.deleted, &messages::journal::hash(&bytes))?;
        let before_index = before_index.filter(|before| fingerprint().as_ref() == Some(before));
        codevalanche_projects::fs::write_atomic(&file, &bytes)?;
        let transcript_index = before_index.zip(fingerprint())
            .map(|(before, after)| (index_path.clone(), before, after));
        let current_tombstones = codevalanche_projects::registry::conversation_tombstone_stamp(&root).ok();
        current_tombstones.as_deref()
            .filter(|stamp| *stamp == previous.tombstone_stamp)
            .and_then(|stamp| codevalanche_projects::registry::conversation_list_storage_stamp(&ctx.projects, wid, &root, stamp).ok())
            .map(|storage_stamp| ListReadConfirmation { revision, storage_stamp, transcript_index })
    } else {
        messages::write(&file, &document)?;
        None
    };
    lease.finish()?;
    Ok((result, confirmation))
}
fn as_value(row: &Summary) -> Result<Value> {
    serde_json::from_str(&serde_json::to_string(row)?)
        .map_err(|_| messages::fail("conversation_utf16_requires_raw_response"))
}
fn visible(row: &Summary, archived: &str) -> bool {
    !messages::is_retired_general(&row.id)
        && row.rest["deletedAt"].is_null()
        && metadata_null(row, "internalVoiceParentConversationId")
        && match archived {
            "include" => true,
            "only" => row.rest["archived"] == true,
            _ => row.rest["archived"] != true,
        }
}
pub fn list(ctx: &Context, wid: &str, archived: &str) -> Result<Vec<Value>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let deleted = messages::deletions(&root)?;
    let mut rows = read(&root, wid)?
        .into_iter()
        .filter(|r| visible(r, archived) && !deleted.contains(&r.id))
        .map(|r| as_value(&r))
        .collect::<Result<Vec<_>>>()?;
    sort(&mut rows);
    Ok(rows)
}
fn sort(rows: &mut [Value]) {
    rows.sort_by(|a, b| {
        b["pinned"]
            .as_bool()
            .cmp(&a["pinned"].as_bool())
            .then_with(|| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()))
    });
}
pub fn get(ctx: &Context, wid: &str, cid: &str) -> Result<Option<Value>> {
    let cid = messages::trim_js_str(cid);
    if cid.is_empty() {
        return Ok(None);
    }
    let root = ctx.metadata_root(wid, "workspace.read")?;
    messages::assert_visible(&root, cid)?;
    read(&root, wid)?
        .iter()
        .find(|r| r.id == cid && r.rest["deletedAt"].is_null())
        .map(as_value)
        .transpose()
}
/// The index half of `readWorkspaceConversationDeletion` (#184): the row
/// exists and carries `deletedAt` (a restorable delete). A purged conversation
/// is the archive tombstones' answer, read by their own reader. An id the
/// index never had (a draft) is not deleted.
pub fn is_deleted(ctx: &Context, wid: &str, cid: &str) -> Result<bool> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    Ok(read(&root, wid)?
        .iter()
        .any(|r| r.id == cid && !r.rest["deletedAt"].is_null()))
}
pub fn get_import(ctx: &Context, wid: &str, cid: &str) -> Result<Option<CreatedConversation>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    messages::assert_visible(&root, cid)?;
    Ok(read(&root, wid)?
        .into_iter()
        .find(|r| r.id == cid && r.rest["deletedAt"].is_null())
        .map(|r| CreatedConversation {
            id: r.id,
            title: r.title,
        }))
}
pub(crate) fn published_transfer_ids(
    root: &Path,
    wid: &str,
) -> Result<std::collections::BTreeSet<String>> {
    Ok(read(root, wid)?
        .into_iter()
        .filter(|row| crate::transfer::is_transfer_id(&row.id) && visible(row, "include"))
        .map(|row| row.id)
        .collect())
}
pub fn raw_get(ctx: &Context, wid: &str, cid: &str) -> Result<Option<String>> {
    if cid.trim().is_empty() {
        return Ok(None);
    }
    let root = ctx.metadata_root(wid, "workspace.read")?;
    messages::assert_visible(&root, cid)?;
    read(&root, wid)?
        .into_iter()
        .find(|r| r.id == cid && r.rest["deletedAt"].is_null())
        .map(|r| serde_json::to_string(&r).map_err(Into::into))
        .transpose()
}
pub fn create_raw(ctx: &Context, wid: &str, source: &str) -> Result<String> {
    let mut fields: indexmap::IndexMap<String, Box<serde_json::value::RawValue>> =
        serde_json::from_str(source)?;
    let title = fields
        .shift_remove("title")
        .filter(|v| v.get() != "null")
        .map(|v| serde_json::from_str::<JsString>(v.get()))
        .transpose()?
        .unwrap_or_default();
    let key = fields
        .shift_remove("idempotencyKey")
        .filter(|v| v.get() != "null")
        .map(|v| serde_json::from_str::<JsString>(v.get()))
        .transpose()?;
    let mut metadata = take_metadata(
        &mut fields,
        &[
            "modelId",
            "reasoningEffort",
            "permissionMode",
            "forkedFromConversationId",
            "forkedFromRunId",
            "forkedFromMessageId",
        ],
    )?;
    preference::owns_model_id(&fields, &mut metadata);
    let mut options = Map::new();
    for (key, value) in fields {
        if [
            "titleSource",
            "automationOwnership",
            "projectlessTask",
            "sideChat",
            "forkedAt",
            "compactResume",
            "modelPreference",
            "coordinator",
        ]
        .contains(&key.as_str())
        {
            options.insert(key, serde_json::from_str(value.get())?);
        }
    }
    let row = create_typed(
        ctx,
        wid,
        title,
        key.as_ref(),
        &Value::Object(options),
        Some(&metadata),
    )?;
    Ok(serde_json::to_string(&row)?)
}
/// Archive operations share the summary lease, including removed sidecars.
pub fn with_archive_rows<T>(
    ctx: &Context,
    wid: &str,
    operation: impl FnOnce(&str, &Path) -> Result<T>,
) -> Result<T> {
    codevalanche_projects::registry::read_sidecar_manifest(&ctx.projects, wid)?;
    let root = ctx.projects.workspace_dir(wid)?;
    let lease = codevalanche_projects::files::lease::DirectoryLease::conversation_list(&ctx.projects, &root)?;
    let file = messages::path(&root, ".creator/conversations.json", false)?;
    let raw = match std::fs::read_to_string(file) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            serde_json::to_string(&json!({"workspaceId":wid,"conversations":[]}))?
        }
        Err(e) => return Err(e.into()),
    };
    let creator = messages::path(&root, ".creator", false)?;
    let result = operation(&raw, &creator);
    lease.finish()?;
    result
}
pub fn raw_list(ctx: &Context, wid: &str, archived: &str) -> Result<String> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let deleted = messages::deletions(&root)?;
    let rows = listing::ordered(read(&root, wid)?, archived, &deleted);
    Ok(serde_json::to_string(&rows)?)
}
fn nullable(v: Option<&Value>) -> Value {
    v.and_then(Value::as_str)
        .map(messages::trim_js_str)
        .filter(|s| !s.is_empty())
        .map_or(Value::Null, |s| json!(s))
}
fn build(ctx: &Context, wid: &str, id: String, title: JsString, input: &Value) -> Result<Summary> {
    let now = ctx.now()?;
    let title = if title.trim().is_empty() {
        JsString::from("New conversation")
    } else {
        title.trim().slice(0, 120)
    };
    let source = if title == "New conversation" {
        "default"
    } else {
        input["titleSource"].as_str().unwrap_or("user")
    };
    let mut rest = Map::new();
    for (k, v) in [
        ("titleSource", json!(source)),
        ("pinned", json!(false)),
        ("archived", json!(false)),
        ("createdAt", json!(now)),
        ("updatedAt", json!(now)),
        ("lastRunId", Value::Null),
        ("lastActivityId", Value::Null),
        ("lastActivityOrder", Value::Null),
        ("lastRunFailed", json!(false)),
        ("readAt", Value::Null),
        ("modelId", nullable(input.get("modelId"))),
        (
            "reasoningEffort",
            input
                .get("reasoningEffort")
                .filter(|v| *v != "")
                .cloned()
                .unwrap_or(Value::Null),
        ),
        ("permissionMode", nullable(input.get("permissionMode"))),
        ("automationProvenance", Value::Null),
        ("internalVoiceParentConversationId", Value::Null),
        ("archiveRecord", Value::Null),
        ("projectlessTaskBinding", Value::Null),
        ("deletedAt", Value::Null),
        (
            "forkedFromConversationId",
            nullable(input.get("forkedFromConversationId")),
        ),
        ("forkedFromRunId", nullable(input.get("forkedFromRunId"))),
        (
            "forkedFromMessageId",
            nullable(input.get("forkedFromMessageId")),
        ),
        (
            "forkedAt",
            input.get("forkedAt").cloned().unwrap_or(Value::Null),
        ),
    ] {
        rest.insert(k.into(), v);
    }
    if let Some(own) = input.get("automationOwnership") {
        let id = own["automationId"].as_str().unwrap_or("").trim();
        let kind = own["kind"].as_str().unwrap_or("");
        // `CodevalancheWorkspaceConversationAutomationProvenanceSchema` (zod).
        if id.is_empty()
            || id.chars().count() > 256
            || !matches!(kind, "standalone" | "dedicated" | "heartbeat")
        {
            return Err(messages::fail("conversation_automation_invalid"));
        }
        rest.insert(
            "automationProvenance".into(),
            json!({"version":1,"automationId":id,"kind":kind}),
        );
    }
    if input["sideChat"] == true {
        rest.insert("sideChat".into(), json!(true));
    }
    if input["coordinator"] == true {
        rest.insert("coordinatorIntent".into(), json!({"admittedRunId":null}));
    }
    preference::born(input, &mut rest);
    normalize(Summary {
        id,
        workspace_id: wid.into(),
        title,
        rest,
        raw_metadata: RawMetadata::new(),
        rest_order: Vec::new(),
        unknown: Vec::new(),
    })
}
pub const RESUME_PREFIX: &str = "cwc_resume_";
fn derive_id(wid: &str, key: &JsString, resume: bool) -> String {
    let prefix = if resume { RESUME_PREFIX } else { "cwc_idem_" };
    format!("{prefix}{}", &messages::journal::hash(format!("{wid}\0{}", key.trim().to_utf8_lossy()))[..48])
}
pub fn create(ctx: &Context, wid: &str, input: &Value) -> Result<Value> {
    let title = JsString::from(input["title"].as_str().unwrap_or(""));
    let key = input["idempotencyKey"].as_str().map(JsString::from);
    let row = create_typed(ctx, wid, title, key.as_ref(), input, None)?;
    as_value(&row)
}
fn create_typed(
    ctx: &Context,
    wid: &str,
    title: JsString,
    key: Option<&JsString>,
    input: &Value,
    metadata: Option<&MetadataPatch>,
) -> Result<Summary> {
    let coordinator = input["coordinator"] == true;
    if coordinator {
        let workspace = ctx.workspace(wid, "workspace.read")?;
        if workspace["ownerId"] != ctx.projects.owner_id
            || input["projectlessTask"] == true
            || input["sideChat"] == true
        {
            return Err(Error::new(
                403,
                "projects_coordinator_owner_required",
                "Only the workspace owner can create its coordinator conversation.",
            ));
        }
    }
    let root = ctx.metadata_root(wid, "workspace.read")?;
    // The same owner identity used by Projects and native run admission.
    let coordinator_key = JsString::from("projects-coordinator");
    let key = if coordinator {
        Some(&coordinator_key)
    } else {
        key
    };
    let id = key.filter(|s| !s.trim().is_empty()).map_or_else(
        || format!("cwc_{}", ctx.next_id()),
        |key| derive_id(wid, key, input["compactResume"] == true),
    );
    messages::assert_visible(&root, &id)?;
    let mut row = build(ctx, wid, id.clone(), title, input)?;
    if let Some(metadata) = metadata {
        apply_metadata(&mut row, metadata);
        row = normalize(row)?;
    }
    mutate(ctx, wid, |rows, workspace| {
        if input["projectlessTask"] == true {
            let reserved = workspace["reservedRole"]
                .as_str()
                .is_some_and(|s| matches!(s.trim(), "tasks_home" | "projectless_task"));
            if !reserved {
                return Err(Error::new(
                    409,
                    "workspace_is_not_reserved_task_storage",
                    format!("Workspace {wid} is a project, not Codevalanche's own task storage, so a conversation in it cannot be recorded as a projectless task."),
                ));
            }
        }
        if let Some(found) = rows.iter_mut().find(|r| r.id == id) {
            if input.get("automationOwnership").is_some()
                && found.rest["automationProvenance"] != row.rest["automationProvenance"]
            {
                return Err(messages::fail("conversation_automation_ownership_conflict"));
            }
            // Repair rows created before the native owner persisted intent,
            // retaining an admitted run and every saved conversation field.
            if coordinator && !found.rest.contains_key("coordinatorIntent") {
                found.rest.insert(
                    "coordinatorIntent".into(),
                    json!({"admittedRunId":null}),
                );
                *found = normalize(found.clone())?;
            }
            return Ok(found.clone());
        }
        let mut row = row;
        if input["projectlessTask"] == true {
            row.rest.insert("projectlessTaskBinding".into(),json!({"conversationId":id,"workspaceId":wid,"workspaceRootDir":workspace["rootDir"],"managed":true}));
        }
        rows.push(row.clone());
        Ok(row)
    })
}
pub fn create_import(ctx: &Context, input: &CreateConversation) -> Result<CreatedConversation> {
    let value = json!({"forkedFromConversationId":input.forked_from_conversation_id,"forkedAt":input.forked_at});
    let row = create_typed(
        ctx,
        &input.workspace_id,
        input.title.clone(),
        Some(&input.idempotency_key),
        &value,
        None,
    )?;
    Ok(CreatedConversation {
        id: row.id,
        title: row.title,
    })
}
pub(crate) fn publish_transfer(ctx: &Context, wid: &str, cid: &str, title: JsString) -> Result<()> {
    let summary = build(ctx, wid, cid.into(), title, &json!({}))?;
    mutate(ctx, wid, |rows, _| {
        if let Some(existing) = rows.iter().find(|row| row.id == cid) {
            if !existing.rest["deletedAt"].is_null() {
                return Err(Error::new(
                    410,
                    "conversation_deleted",
                    "Conversation was deleted.",
                ));
            }
        } else {
            rows.push(summary);
        }
        Ok(())
    })
}
fn update_inner(
    ctx: &Context,
    wid: &str,
    cid: &str,
    input: &Value,
    raw_title: Option<&JsString>,
    scalar: bool,
    metadata: Option<&MetadataPatch>,
    list_revision: Option<&str>,
) -> Result<(Summary, Option<ListReadConfirmation>)> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    archived_with_project::refuse_without_project(ctx, wid, input)?;
    let marks_read = input["readAt"].is_string()
        && [
            "title",
            "pinned",
            "archived",
            "modelId",
            "modelPreference",
            "reasoningEffort",
            "permissionMode",
        ]
        .iter()
        .all(|k| input.get(*k).is_none());
    let finish = |row: &Summary| -> Result<Summary> {
        if scalar {
            as_value(row)?;
        }
        Ok(row.clone())
    };
    let title_value = raw_title.cloned().or_else(|| {
        input
            .get("title")
            .map(|title| JsString::from(title.as_str().unwrap_or("")))
    });
    let list_revision = list_revision.filter(|_| {
        marks_read && input.get("readActivity").is_some() && input.as_object().is_some_and(|input| input.len() == 2)
    });
    let tombstone_stamp = list_revision.and_then(|_| codevalanche_projects::registry::conversation_tombstone_stamp(&root).ok());
    let deleted = messages::deletions(&root)?;
    messages::assert_visible_in(&deleted, cid)?;
    let expected = list_revision.zip(tombstone_stamp.as_deref())
        .map(|(expected, tombstone_stamp)| ListReadPreimage { expected, deleted: &deleted, tombstone_stamp });
    let ((row, activity_matches), revision) = mutate_with_list_revision(ctx, wid, expected, |rows, workspace| {
        let r = rows
            .iter_mut()
            .find(|r| r.id == cid)
            .ok_or_else(|| Error::new(404, "conversation_not_found", "Conversation not found."))?;
        if let Some(a) = input.get("readActivity") {
            if r.rest["lastActivityId"] != a["id"] || r.rest["lastActivityOrder"] != a["order"] {
                return Ok((finish(r)?, false));
            }
        }
        if !row_time::is_as_planned(input, r) {
            return Err(Error::new(
                409,
                "conversation_revision_conflict",
                "Conversation changed since this retention action was planned.",
            ));
        }
        if let Some(title) = &title_value {
            let title = title.trim();
            if !title.is_empty() {
                r.title = title.slice(0, 120);
                r.rest.insert("titleSource".into(), json!("user"));
            }
        }
        for k in ["pinned", "archived", "readAt", "reasoningEffort"] {
            if let Some(v) = input.get(k) {
                r.raw_metadata.shift_remove(k);
                r.rest.insert(
                    k.into(),
                    if k == "reasoningEffort" && v == "" {
                        Value::Null
                    } else {
                        v.clone()
                    },
                );
            }
        }
        for k in ["modelId", "permissionMode"] {
            if input.get(k).is_some() {
                r.raw_metadata.shift_remove(k);
                r.rest.insert(k.into(), nullable(input.get(k)));
            }
        }
        if let Some(metadata) = metadata {
            apply_metadata(r, metadata);
        }
        preference::patch(r, input);
        if input["archived"] == true {
            r.rest.insert("pinned".into(), json!(false));
            let reason = if input["archiveReason"] == "auto_inactive" {
                "auto_inactive"
            } else {
                "manual"
            };
            let inactive = if reason == "auto_inactive" {
                input["archiveInactiveDays"]
                    .as_f64()
                    .filter(|n| n.is_finite() && *n > 0.0)
                    .map(|n| json!(n.trunc() as u64))
            } else {
                None
            };
            let at = archived_with_project::mark(r, input, json!(ctx.now()?));
            r.rest.insert("archiveRecord".into(),json!({"archivedAt":at,"reason":reason,"inactiveDays":inactive.unwrap_or(Value::Null),"originWorkspaceId":wid,"originWorkspaceName":workspace["name"].as_str().unwrap_or("").trim(),"originWorkspaceRootDir":workspace["rootDir"].as_str().unwrap_or("").trim(),"originProjectless":input["archiveOriginProjectless"]==true}));
        } else if input["archived"] == false {
            archived_with_project::brought_back(r);
        }
        if row_time::is_activity(input) {
            r.rest.insert("updatedAt".into(), json!(ctx.now()?));
        }
        Ok((finish(r)?, true))
    })?;
    // A disappeared, hidden or moved row forces an ordinary list read.
    let revision = revision.filter(|_| activity_matches && visible(&row, "include"));
    if let Some((path, before, after)) = revision.as_ref().and_then(|receipt| receipt.transcript_index.as_ref()) {
        crate::projection::slice_witness::confirm_read(ctx, wid, cid, path, before, after);
    }
    Ok((row, revision))
}
/// Permanent delete (Maintainer, 13 Nov 2026): the conversation's row leaves the
/// index for good. Returns its last run id, when it had one.
/// A live row's last run id, read without turning the row into a client value:
/// a title holding a lone UTF-16 half (kept byte-exact) must not stop a delete.
/// `None`: no live row. `Some(None)`: a row that never ran.
pub(crate) fn live_last_run(ctx: &Context, wid: &str, cid: &str) -> Result<Option<Option<String>>> {
    if cid.trim().is_empty() {
        return Ok(None);
    }
    let root = ctx.metadata_root(wid, "workspace.read")?;
    messages::assert_visible(&root, cid)?;
    Ok(read(&root, wid)?
        .into_iter()
        .find(|r| r.id == cid && r.rest.get("deletedAt").map_or(true, Value::is_null))
        .map(|r| r.rest.get("lastRunId").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_owned)))
}
pub(crate) fn remove_row(ctx: &Context, wid: &str, cid: &str) -> Result<Option<String>> {
    mutate(ctx, wid, |rows, _| {
        let last = rows
            .iter()
            .find(|r| r.id == cid)
            .and_then(|r| r.rest.get("lastRunId").and_then(Value::as_str))
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        rows.retain(|r| r.id != cid);
        Ok(last)
    })
}
fn delete_inner(ctx: &Context, wid: &str, cid: &str) -> Result<Value> {
    mutate(ctx, wid, |rows, _| {
        let r = rows
            .iter_mut()
            .find(|r| r.id == cid)
            .ok_or_else(|| Error::new(404, "conversation_not_found", "Conversation not found."))?;
        if r.rest["deletedAt"].is_null() {
            let now = ctx.now()?;
            r.rest.insert("deletedAt".into(), json!(now));
            r.rest.insert("updatedAt".into(), json!(now));
            r.rest.insert("pinned".into(), json!(false));
        }
        Ok(json!({"ok":true}))
    })
}
pub fn touch(ctx: &Context, wid: &str, cid: &str, message: &Message) -> Result<()> {
    let now = ctx.now()?;
    let logical = message
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&message.id);
    let kind = if message
        .run_id
        .as_ref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        "run"
    } else {
        "message"
    };
    let hash = messages::journal::hash(serde_json::to_string(
        &json!({"version":1,"conversationId":cid,"kind":kind,"logicalId":logical}),
    )?);
    let id = format!("cwa_{hash}");
    let activity_at = if message.extra.contains_key("statusLabel")
        && message.run_id.is_none()
        && message.created_at < now
    {
        &message.created_at
    } else {
        &now
    };
    let phase = if message.role == "assistant" {
        "1"
    } else {
        "0"
    };
    let order = format!("{activity_at}|{phase}|{id}");
    // The line under the title (`lastReplyRecap`) is not written here: a model
    // writes it after the reply (`recap_apply`), never a sentence copied out of
    // the reply (1.1.36, bug 11). Until then the line there was stays.
    mutate(ctx, wid, |rows, workspace| {
        messages::assert_visible(&ctx.projects.metadata_root(workspace)?, cid)?;
        let r = rows
            .iter_mut()
            .find(|r| r.id == cid)
            .ok_or_else(|| Error::new(404, "conversation_not_found", "Conversation not found."))?;
        let old_id = metadata_string(r, "lastActivityId");
        let old_order_owned = metadata_string(r, "lastActivityOrder");
        let old_order = old_order_owned.as_ref();
        let same = old_id.as_ref().is_some_and(|s| s == id.as_str());
        let phase_is = |order: &JsString, value: u16| {
            order.units().split(|u| *u == 124).nth(1) == Some(std::slice::from_ref(&value))
        };
        let newer = old_order.is_none_or(|s| order > s.to_utf8_lossy() || (*activity_at == now && listing::ahead_of_the_clock(s)));
        let late = same && old_order.is_some_and(|s| phase_is(s, 49)) && phase == "0";
        let accept = !late && (same || newer);
        if accept {
            let changed = !same || (old_order.is_some_and(|s| phase_is(s, 48)) && phase == "1");
            if message.run_id.is_some() {
                r.raw_metadata.shift_remove("lastRunId");
                r.rest.insert("lastRunId".into(), json!(message.run_id));
                // Check of 1.1.56 (11 Nov 2026): a conversation whose run
                // failed sat under "Done" with the idle icon. The run's answer
                // row says whether it failed; the sidebar shows it in red.
                if message.role == "assistant" {
                    r.rest.insert("lastRunFailed".into(), json!(message.run_status.as_deref() == Some("failed")));
                }
            }
            r.raw_metadata.shift_remove("lastActivityId");
            r.rest.insert("lastActivityId".into(), json!(id));
            if newer {
                r.raw_metadata.shift_remove("lastActivityOrder");
                r.rest.insert("lastActivityOrder".into(), json!(order));
            }
            if changed {
                r.rest.insert("readAt".into(), Value::Null);
                r.rest.insert("updatedAt".into(), json!(now));
            }
        }
        Ok(())
    })
}
pub fn page(
    ctx: &Context,
    wid: &str,
    archived: &str,
    limit: usize,
    cursor: Option<&str>,
) -> Result<Value> {
    if !(1..=1000).contains(&limit) {
        return Err(Error::new(
            400,
            "conversation_page_invalid",
            "Invalid conversation page limit.",
        ));
    }
    let snapshot = listing::load(ctx, wid, archived, true)?;
    let boundary = cursor
        .map(|s| {
            if s.len() > 512 {
                return Err(messages::fail("conversation_page_cursor_invalid"));
            }
            let bytes = URL_SAFE_NO_PAD
                .decode(s)
                .map_err(|_| messages::fail("conversation_page_cursor_invalid"))?;
            let v: Value = serde_json::from_slice(&bytes)?;
            if v["v"] != 1
                || !matches!(v["p"].as_u64(), Some(0 | 1))
                || v["u"].as_str().is_none_or(|s| s.is_empty() || s.len() > 64)
                || v["i"].as_str()
                    .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > crate::imports::wire::CHAT_UTF16)
            {
                return Err(messages::fail("conversation_page_cursor_invalid"));
            }
            Ok(v)
        })
        .transpose()?;
    let (raw, next) = snapshot.page(limit, boundary.as_ref())?;
    let rows: Value = serde_json::from_str(&raw)
        .map_err(|_| messages::fail("conversation_utf16_requires_raw_response"))?;
    Ok(json!({"conversations":rows,"nextCursor":next,"totalCount":snapshot.len()}))
}

pub fn update(ctx: &Context, wid: &str, cid: &str, input: &Value) -> Result<Value> {
    let (row, _) = update_typed(ctx, wid, cid, input, None, true, None, None)?;
    as_value(&row)
}
fn update_typed(
    ctx: &Context,
    wid: &str,
    cid: &str,
    input: &Value,
    title: Option<&JsString>,
    scalar: bool,
    metadata: Option<&MetadataPatch>,
    list_revision: Option<&str>,
) -> Result<(Summary, Option<ListReadConfirmation>)> {
    if input.get("archived").is_some() {
        crate::search::mutate(ctx, wid, || {
            let result = update_inner(ctx, wid, cid, input, title, scalar, metadata, None)?;
            crate::search::record_visibility(cid, input["archived"] == true);
            Ok(result)
        })
    } else {
        update_inner(ctx, wid, cid, input, title, scalar, metadata, list_revision)
    }
}
/// PATCH a summary without passing its title through a Unicode-scalar Value.
pub fn update_raw(ctx: &Context, wid: &str, cid: &str, input: &str) -> Result<String> {
    update_raw_with_list_revision(ctx, wid, cid, input, None).map(|(row, _)| row)
}
pub(crate) fn update_raw_with_list_revision(
    ctx: &Context, wid: &str, cid: &str, input: &str, list_revision: Option<&str>,
) -> Result<(String, Option<ListReadConfirmation>)> {
    let mut fields: indexmap::IndexMap<String, Box<serde_json::value::RawValue>> =
        serde_json::from_str(input)?;
    let title = fields.shift_remove("title");
    let raw_title = title
        .as_ref()
        .filter(|value| value.get() != "null")
        .map(|value| serde_json::from_str::<JsString>(value.get()))
        .transpose()?;
    let metadata = take_metadata(
        &mut fields,
        &["modelId", "reasoningEffort", "permissionMode"],
    )?;
    let mut options = Map::new();
    for key in metadata.keys() {
        options.insert(key.clone(), Value::Null);
    }
    for (key, value) in fields {
        if [
            "pinned",
            "archived",
            "modelId",
            "modelPreference",
            "reasoningEffort",
            "permissionMode",
            "expectedUpdatedAt",
            "readAt",
            "readActivity",
            "archiveReason",
            "archiveInactiveDays",
            "archiveOriginProjectless", "archivedWithProject",
        ]
        .contains(&key.as_str())
        {
            options.insert(key, serde_json::from_str(value.get())?);
        }
    }
    if title.is_some() {
        options.insert("title".into(), Value::Null);
    }
    let (row, revision) = update_typed(
        ctx,
        wid,
        cid,
        &Value::Object(options),
        raw_title.as_ref(),
        false,
        Some(&metadata),
        list_revision,
    )?;
    Ok((serde_json::to_string(&row)?, revision))
}
pub fn delete(ctx: &Context, wid: &str, cid: &str) -> Result<Value> {
    crate::search::mutate(ctx, wid, || {
        let result = delete_inner(ctx, wid, cid)?;
        crate::search::record_visibility(cid, true);
        Ok(result)
    })
}
#[cfg(test)]
#[path = "zod_length_tests.rs"]
mod zod_length_tests;
#[cfg(test)]
mod coordinator_tests;
#[cfg(test)]
mod retired_general_tests;
#[cfg(test)]
pub(crate) use coordinator_tests::{fixture as test_fixture, http as test_http};
#[cfg(test)] mod model_recap_tests;

#[cfg(test)]
mod listing_tests;

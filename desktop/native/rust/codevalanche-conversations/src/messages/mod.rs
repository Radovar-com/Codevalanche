//! Durable conversation-local message authority. HEAD is the only publication point.
use crate::{Context, Error, Result};
use codevalanche_conversation_import::{is_import_message_id, sink::{ImportAppend, ImportMessage}, JsString};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};
mod annotations;
pub mod journal;
mod migration;
mod moment;
mod runtime;
mod schema;
mod send_projection;
mod turns;
pub use send_projection::send_assistant_body_sha256;
pub use runtime::{
    CommittedSendPrompt,
    append_runtime, commit_runtime_terminal, complete_runtime_projection, projection_evidence,
    NativeSettlement, ProjectionEvidence, RuntimeMessageEvidence, TerminalEvidence,
};
pub use turns::{begin_turn, begin_turn_raw, commit_turn, commit_turn_raw};

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub title: JsString,
    pub body: JsString,
    pub created_at: String,
    #[serde(default)]
    pub model_id: JsString,
    #[serde(default)]
    pub origin_conversation_id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub run_status: Option<String>,
    #[serde(default, deserialize_with = "annotations::read_lead")]
    pub steer_segment_lead: Option<JsString>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
impl Serialize for Message {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("id", &self.id)?;
        map.serialize_entry("conversationId", &self.conversation_id)?;
        map.serialize_entry("role", &self.role)?;
        map.serialize_entry("title", &self.title)?;
        map.serialize_entry("body", &self.body)?;
        map.serialize_entry("createdAt", &self.created_at)?;
        map.serialize_entry("modelId", &self.model_id)?;
        map.serialize_entry("originConversationId", &self.origin_conversation_id)?;
        map.serialize_entry("runId", &self.run_id)?;
        map.serialize_entry("runStatus", &self.run_status)?;
        for k in [
            "hasRuntimeGeneratedNormalSuccessReceipt",
            "runtimeProvenance",
            "attachments",
            "statusLabel",
            "steerSegments",
            "steerSegmentLead",
            "promptOrigin",
            "promptBodyKind",
            "queueRowId",
            "status",
        ] {
            if k == "steerSegmentLead" {
                if let Some(lead) = &self.steer_segment_lead {
                    map.serialize_entry(k, lead)?;
                    continue;
                }
            }
            if let Some(value) = self.extra.get(k) {
                map.serialize_entry(k, value)?;
            }
        }
        map.end()
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppendAuthority {
    Client,
    Import,
    Fork,
    Runtime,
    RuntimeRecovery,
    RuntimeSend,
}
pub(crate) fn fail(code: &str) -> Error {
    Error::new(500, code, code)
}
/// The project-wide "General" chat had this fixed id. It is retired (owner,
/// 24 Nov 2026): no chat is created, opened or written under it, and a row,
/// message or run without a chat id belongs to no chat at all.
pub const RETIRED_GENERAL_ID: &str = "default";
/// True for the retired General id (see [`RETIRED_GENERAL_ID`]).
pub fn is_retired_general(cid: &str) -> bool {
    trim_js_str(cid) == RETIRED_GENERAL_ID
}
/// The trimmed chat id. A blank id stays blank: it names no chat.
pub fn normalize_id(cid: &str) -> String {
    trim_js_str(cid).into()
}
pub(crate) fn js_whitespace(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
pub(crate) fn trim_js_str(value: &str) -> &str {
    value.trim_matches(js_whitespace)
}
pub(crate) fn path(root: &Path, relative: &str, write: bool) -> Result<PathBuf> {
    use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
    codevalanche_projects::fs::assert_physical_directory(root)?;
    let grant = FsGrant::new(
        root.canonicalize()?,
        if write {
            GrantMode::ReadWrite
        } else {
            GrantMode::ReadOnly
        },
    )
    .map_err(|e| Error::new(400, "path_invalid", e.to_string()))?;
    ContainedFs::open(grant)
        .resolve(relative, if write { Access::Write } else { Access::Read })
        .map_err(|e| Error::new(400, "path_invalid", e.to_string()))
}
#[cfg(test)]
thread_local! {
    static OBSERVED_READS: std::cell::RefCell<Option<Vec<PathBuf>>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn read<T: serde::de::DeserializeOwned>(file: &Path) -> Result<Option<T>> {
    crate::projection::slice_witness::observe(file);
    #[cfg(test)]
    OBSERVED_READS.with(|observed| {
        if let Some(paths) = observed.borrow_mut().as_mut() {
            paths.push(file.to_owned());
        }
    });
    match std::fs::read(file) {
        Ok(bytes) => {
            if bytes.iter().all(u8::is_ascii_whitespace) {
                return Err(fail("conversation_message_store_blank_document"));
            }
            serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| fail("conversation_message_store_malformed_document"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
pub(crate) fn write<T: Serialize>(file: &Path, value: &T) -> Result<()> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    codevalanche_projects::fs::write_atomic(file, &bytes)
}
/// The message's zod schema; its string limits count code points.
pub(crate) fn validate(m: &mut Message) -> Result<()> {
    if m.id.is_empty()
        || m.id.chars().count() > 160
        || m.conversation_id.is_empty()
        || m.conversation_id.chars().count() > 160
        || !matches!(m.role.as_str(), "user" | "assistant")
        || m.title.is_empty()
        || m.title.code_points() > 160
        || m.body.is_empty()
        || m.model_id.code_points() > 160
        || !m.created_at.ends_with('Z')
        || chrono::DateTime::parse_from_rfc3339(&m.created_at).is_err()
        || m.run_id.as_ref().is_some_and(String::is_empty)
        || m.origin_conversation_id
            .as_ref()
            .is_some_and(|s| s.is_empty() || s.chars().count() > 160)
        || m.run_status.as_deref().is_some_and(|s| {
            !matches!(
                s,
                "completed" | "completed_with_warnings" | "failed" | "cancelled"
            )
        })
    {
        return Err(fail("conversation_message_invalid"));
    }
    const KEYS: &[&str] = &[
        "hasRuntimeGeneratedNormalSuccessReceipt",
        "runtimeProvenance",
        "attachments",
        "statusLabel",
        "steerSegments",
        "steerSegmentLead",
        "promptOrigin",
        "promptBodyKind",
        "queueRowId",
        "status",
    ];
    m.extra.retain(|k, _| KEYS.contains(&k.as_str()));
    for (k, max) in [("statusLabel", 120usize), ("steerSegmentLead", usize::MAX)] {
        if m.extra.get(k).is_some_and(|v| {
            v.as_str().is_none_or(|s| {
                s.chars().count() > max || (k == "statusLabel" && s.is_empty())
            })
        }) {
            m.extra.remove(k);
        }
    }
    if m.extra
        .get("status")
        .is_some_and(|v| !matches!(v.as_str(), Some("done" | "error")))
    {
        m.extra.remove("status");
    }
    if m.extra
        .get("promptOrigin")
        .is_some_and(|v| v != "harness_turn")
    {
        m.extra.remove("promptOrigin");
    }
    if let Some(p) = m.extra.get_mut("runtimeProvenance") {
        if p["kind"] == "creator_desktop_agent_run" {
            p["kind"] = Value::String("codevalanche_desktop_agent_run".into());
        }
        if p["v"].as_f64() != Some(1.0)
            || p["kind"] != "codevalanche_desktop_agent_run"
            || p["runId"].as_str().is_none_or(str::is_empty)
            || !matches!(p["role"].as_str(), Some("user" | "assistant"))
        {
            return Err(fail("conversation_message_provenance_invalid"));
        }
        p["v"] = serde_json::json!(1);
    }
    if m.extra.get("promptBodyKind").is_some_and(|value| {
        value != "harness_turn_fallback" || m.role != "user"
            || m.extra.get("promptOrigin").is_none_or(|origin| origin != "harness_turn")
            || !canonical(m)
    }) {
        m.extra.remove("promptBodyKind");
    }
    // Only the run that started from the row may say which row it was.
    if m.extra.get("queueRowId").is_some_and(|value| {
        value.as_str().is_none_or(|id| id.is_empty() || id.chars().count() > 160) || m.role != "user" || !canonical(m)
    }) {
        m.extra.remove("queueRowId");
    }
    schema::extra(m)?;
    Ok(())
}
pub fn list(ctx: &Context, wid: &str, cid: &str) -> Result<Vec<Message>> {
    list_with_send_proofs(ctx, wid, cid, &[]).map(|(rows, _)| rows)
}
pub(crate) fn list_with_send_proofs(ctx: &Context, wid: &str, cid: &str, runs: &[&str]) -> Result<(Vec<Message>, Vec<bool>)> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    if !transfer_is_visible(&root, wid, &cid)? {
        return Ok((Vec::new(), vec![true; runs.len()]));
    }
    let (mut rows, recorded) = match migration::classify(&root, wid)? {
        migration::Format::Absent => (Vec::new(), vec![false; runs.len()]),
        migration::Format::Legacy { messages, .. } => {
            let messages: Vec<_> = messages.into_iter().filter(|m| normalize_id(&m.conversation_id) == cid).collect();
            let recorded = legacy_send_proofs(messages.iter(), runs);
            (messages, recorded)
        }
        migration::Format::Store(marker) => {
            let (rows, recorded) = journal::Store::new(&root, wid, &cid, &marker.store_id)?.read_all_with_send_proofs(runs)?;
            (rows.into_iter().map(|r| r.message).collect(), recorded)
        }
    };
    rows.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    Ok((rows, recorded))
}
pub fn list_raw(ctx: &Context, wid: &str, cid: &str) -> Result<String> {
    Ok(serde_json::to_string(&list(ctx, wid, cid)?)?)
}
pub fn recorded_run_replies(ctx: &Context, wid: &str, cid: &str, runs: &[&str]) -> Result<Vec<bool>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    if !transfer_is_visible(&root, wid, &cid)? {
        return Ok(vec![true; runs.len()]);
    }
    match migration::classify(&root, wid)? {
        migration::Format::Absent => Ok(vec![false; runs.len()]),
        migration::Format::Legacy { messages, .. } => {
            let existing: std::collections::HashSet<_> = messages.iter()
                .filter(|message| normalize_id(&message.conversation_id) == cid)
                .map(|message| message.id.as_str()).collect();
            Ok(runs.iter().map(|run| existing.contains(format!("desktop-run-assistant:{run}").as_str())).collect())
        }
        migration::Format::Store(marker) => journal::Store::new(&root, wid, &cid, &marker.store_id)?
            .recorded_run_replies(runs),
    }
}
fn legacy_send_proofs<'a>(messages: impl Iterator<Item = &'a Message>, runs: &[&str]) -> Vec<bool> {
    if runs.is_empty() {
        return Vec::new();
    }
    let existing: std::collections::HashSet<_> = messages.filter(|message| message.role == "user")
        .filter_map(|message| message.run_id.as_deref().or_else(|| message.id.strip_prefix("desktop-run-user:")))
        .collect();
    runs.iter().map(|run| existing.contains(run)).collect()
}
pub fn recorded_send_prompts(ctx: &Context, wid: &str, cid: &str, runs: &[&str]) -> Result<Vec<bool>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    if !transfer_is_visible(&root, wid, &cid)? {
        return Ok(vec![true; runs.len()]);
    }
    match migration::classify(&root, wid)? {
        migration::Format::Absent => Ok(vec![false; runs.len()]),
        migration::Format::Legacy { messages, .. } => {
            Ok(legacy_send_proofs(messages.iter().filter(|message| normalize_id(&message.conversation_id) == cid), runs))
        }
        migration::Format::Store(marker) => journal::Store::new(&root, wid, &cid, &marker.store_id)?
            .recorded_send_prompts(runs),
    }
}
pub fn append_raw(
    ctx: &Context,
    wid: &str,
    cid: &str,
    source: &str,
    authority: AppendAuthority,
) -> Result<String> {
    let messages: Vec<Message> = serde_json::from_str(source)?;
    Ok(serde_json::to_string(&append(
        ctx, wid, cid, &messages, authority,
    )?)?)
}
pub fn is_runtime_owned_id(id: &str) -> bool {
    id.starts_with("desktop-run-")
}
pub fn list_all(ctx: &Context, wid: &str) -> Result<Vec<Message>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let rows = match migration::classify(&root, wid)? {
        migration::Format::Absent => Vec::new(),
        migration::Format::Legacy { messages, .. } => messages,
        migration::Format::Store(marker) => journal::all(&root, wid, &marker.store_id)?,
    };
    let deleted = deletions(&root)?;
    let transfers = if rows
        .iter()
        .any(|row| crate::transfer::is_transfer_id(trim_js_str(&row.conversation_id)))
    {
        crate::conversations::published_transfer_ids(&root, wid)?
    } else {
        BTreeSet::new()
    };
    Ok(rows
        .into_iter()
        .filter(|m| {
            let cid = normalize_id(&m.conversation_id);
            !deleted.contains(&cid)
                && (!crate::transfer::is_transfer_id(&cid) || transfers.contains(&cid))
        })
        .collect())
}
fn transfer_is_visible(root: &Path, wid: &str, cid: &str) -> Result<bool> {
    Ok(!crate::transfer::is_transfer_id(cid)
        || crate::conversations::published_transfer_ids(root, wid)?.contains(cid))
}
pub fn version(ctx: &Context, wid: &str, cid: &str) -> Result<String> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    if !transfer_is_visible(&root, wid, &cid)? {
        return Ok("absent".into());
    }
    Ok(match migration::classify(&root, wid)? {
        migration::Format::Absent => "absent".into(),
        migration::Format::Legacy { bytes, .. } => format!("legacy:{}", journal::hash(&bytes)),
        migration::Format::Store(m) => {
            let h = journal::Store::new(&root, wid, &cid, &m.store_id)?.head()?;
            format!(
                "store:{}:{}:{}",
                m.store_id,
                h.as_ref().map_or(0, |h| h.revision),
                h.and_then(|h| h.batch_id).unwrap_or_default()
            )
        }
    })
}
pub fn append(
    ctx: &Context,
    wid: &str,
    cid: &str,
    messages: &[Message],
    authority: AppendAuthority,
) -> Result<Vec<Message>> {
    append_internal(ctx, wid, cid, messages, authority, None)
}
/// Generic ingress may read a run's display verdict from its owner without granting provenance.
pub fn append_client(
    ctx: &Context,
    wid: &str,
    cid: &str,
    messages: &[Message],
    owner: &dyn RuntimeMessageEvidence,
) -> Result<Vec<Message>> {
    append_internal(
        ctx,
        wid,
        cid,
        messages,
        AppendAuthority::Client,
        Some(owner),
    )
}
fn append_internal(
    ctx: &Context,
    wid: &str,
    cid: &str,
    messages: &[Message],
    authority: AppendAuthority,
    owner: Option<&dyn RuntimeMessageEvidence>,
) -> Result<Vec<Message>> {
    let (root, cid, incoming) = prepare_append(ctx, wid, cid, messages, authority, owner)?;
    if incoming.is_empty() {
        return Ok(Vec::new());
    }
    crate::search::mutate(ctx, wid, || {
        let marker = migration::ensure(ctx, &root, wid)?;
        let store = journal::Store::new(&root, wid, &cid, &marker.store_id)?;
        let incoming = moment::in_order(ctx, &store, incoming, authority)?;
        let retained = match authority {
            AppendAuthority::RuntimeRecovery => store.append_owned(ctx, incoming.clone(), None, Some("assistant"), None)?,
            AppendAuthority::RuntimeSend => store.append_owned(ctx, incoming.clone(), None, Some("user"),
                owner.and_then(|owner| owner.committed_send_admission_key()))?,
            _ => store.append(ctx, incoming.clone())?,
        };
        let accepted = retained_appended(retained, &incoming);
        if let Some(last) = accepted.last() {
            crate::conversations::touch(ctx, wid, &cid, last)?;
        }
        Ok(accepted)
    })
}
fn prepare_append(
    ctx: &Context,
    wid: &str,
    cid: &str,
    messages: &[Message],
    authority: AppendAuthority,
    owner: Option<&dyn RuntimeMessageEvidence>,
) -> Result<(PathBuf, String, Vec<Message>)> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    if !transfer_is_visible(&root, wid, &cid)? {
        return Err(Error::new(
            404,
            "conversation_not_found",
            "Conversation not found.",
        ));
    }
    let mut incoming = Vec::new();
    for raw in messages {
        let mut m = raw.clone();
        m.conversation_id = cid.clone();
        if authority != AppendAuthority::Fork {
            m.origin_conversation_id = None;
        }
        if matches!(
            authority,
            AppendAuthority::Client | AppendAuthority::Import | AppendAuthority::Fork
        ) {
            if authority != AppendAuthority::Fork {
                m.run_status = None;
                m.extra.remove("hasRuntimeGeneratedNormalSuccessReceipt");
            }
            m.extra.remove("runtimeProvenance");
            m.extra.remove("promptOrigin");
            m.extra.remove("promptBodyKind");
        } else if let Some(run) = &m.run_id {
            if m.id == format!("desktop-run-{}:{run}", m.role) {
                m.extra.insert("runtimeProvenance".into(),serde_json::json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":run,"role":m.role}));
            } else {
                m.extra.remove("runtimeProvenance");
                m.extra.remove("promptOrigin");
                m.extra.remove("promptBodyKind");
            }
        } else {
            m.extra.remove("runtimeProvenance");
            m.extra.remove("promptOrigin");
            m.extra.remove("promptBodyKind");
        }
        if m.role == "assistant" && m.run_status.is_none() {
            if let (Some(run), Some(owner)) = (&m.run_id, owner) {
                m.run_status = owner.run_status_for_conversation(wid, &cid, run)?;
            }
        }
        validate(&mut m)?;
        if !m.body.trim().is_empty() {
            incoming.push(m)
        }
    }
    Ok((root, cid, incoming))
}
pub(super) fn retained_appended(persisted: Vec<Message>, incoming: &[Message]) -> Vec<Message> {
    fn given(mut m: Message) -> Message {
        m.extra.remove("steerSegments");
        m.extra.remove("steerSegmentLead");
        m.steer_segment_lead = None;
        if m.extra
            .get("runtimeProvenance")
            .is_some_and(|p| p["projectionCompleted"] == true)
        {
            let p = &m.extra["runtimeProvenance"];
            m.extra.insert("runtimeProvenance".into(),serde_json::json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":p["runId"],"role":p["role"]}));
        }
        m
    }
    let mut unmatched = incoming.iter().cloned().map(given).collect::<Vec<_>>();
    persisted
        .into_iter()
        .filter(|m| {
            if let Some(i) = unmatched.iter().position(|i| *i == given(m.clone())) {
                unmatched.remove(i);
                true
            } else {
                false
            }
        })
        .collect()
}
pub fn append_import(
    ctx: &Context,
    wid: &str,
    cid: &str,
    messages: &[ImportMessage],
) -> Result<ImportAppend> {
    let rows = messages
        .iter()
        .map(|m| Message {
            id: m.id.clone(),
            conversation_id: m.conversation_id.clone(),
            role: m.role.clone(),
            title: m.title.clone(),
            body: m.body.clone(),
            created_at: m.created_at.clone(),
            model_id: m.model_id.clone(),
            origin_conversation_id: None,
            run_id: None,
            run_status: None,
            steer_segment_lead: None,
            extra: Map::new(),
        })
        .collect::<Vec<_>>();
    let (root, cid, incoming) = prepare_append(ctx, wid, cid, &rows, AppendAuthority::Import, None)?;
    if incoming.is_empty() {
        return Ok(ImportAppend::Appended);
    }
    crate::search::mutate_after_check(ctx, wid, |begin| {
        let (marker, repair_marker_after) = match migration::classify(&root, wid)? {
            migration::Format::Store(marker) => (marker, true),
            migration::Format::Legacy { messages, .. }
                if messages.iter().any(|m| {
                    normalize_id(&m.conversation_id) == cid && !is_import_message_id(&m.id)
                }) =>
            {
                return Ok(ImportAppend::MirrorClaimed);
            }
            _ => {
                // A new or import-only legacy ledger can be prepared after
                // the search index opens, under the workspace search lease.
                begin()?;
                (migration::ensure(ctx, &root, wid)?, false)
            }
        };
        let store = journal::Store::new(&root, wid, &cid, &marker.store_id)?;
        let Some(retained) = store.append_import(ctx, incoming.clone(), begin)? else {
            return Ok(ImportAppend::MirrorClaimed);
        };
        // A v2 store can be recovered from its generation with no marker.
        // Leave that repair until the import has been admitted and HEAD released.
        if repair_marker_after {
            migration::ensure(ctx, &root, wid)?;
        }
        let accepted = retained_appended(retained, &incoming);
        if let Some(last) = accepted.last() {
            crate::conversations::touch(ctx, wid, &cid, last)?;
        }
        Ok(ImportAppend::Appended)
    })
}
pub(crate) fn publish_transfer(
    ctx: &Context,
    wid: &str,
    cid: &str,
    title: JsString,
    pending: &[Message],
) -> Result<()> {
    let root = ctx.metadata_root(wid, "workspace.edit")?;
    assert_visible(&root, cid)?;
    crate::search::mutate(ctx, wid, || {
        let marker = migration::ensure(ctx, &root, wid)?;
        let store = journal::Store::new(&root, wid, cid, &marker.store_id)?;
        let staged: BTreeSet<_> = store
            .read_all()?
            .into_iter()
            .map(|row| row.message.id)
            .collect();
        let missing: Vec<_> = pending
            .iter()
            .filter(|row| !staged.contains(&row.id))
            .cloned()
            .collect();
        if !missing.is_empty() {
            store.append(ctx, missing)?;
        }
        // The index row makes the complete transcript visible to ordinary readers.
        crate::conversations::publish_transfer(ctx, wid, cid, title)?;
        crate::search::record_visibility(cid, false);
        Ok(())
    })
}
pub fn remove_runs(ctx: &Context, wid: &str, cid: &str, runs: &[String]) -> Result<Vec<Message>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    crate::search::mutate(ctx, wid, || {
        let marker = migration::ensure(ctx, &root, wid)?;
        journal::Store::new(&root, wid, &cid, &marker.store_id)?.remove_runs(ctx, runs)
    })
}
/// One steered message's row, taken back when the message returned to the queue.
pub fn remove_runtime_row(ctx: &Context, wid: &str, cid: &str, message_id: &str) -> Result<()> {
    let Some((run, _)) = message_id.strip_prefix("desktop-run-steer:").and_then(|rest| rest.split_once(':')) else {
        return Err(Error::new(400, "conversation_message_not_removable", "conversation_message_not_removable"));
    };
    let root = ctx.metadata_root(wid, "workspace.edit")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    crate::search::mutate(ctx, wid, || {
        let marker = migration::ensure(ctx, &root, wid)?;
        journal::Store::new(&root, wid, &cid, &marker.store_id)?.update_turn(ctx, run, &[message_id], |rows| {
            Ok((rows.into_iter().filter(|row| row.id != message_id).collect(), ()))
        })
    })
}
mod deletion_ids;
pub(crate) use deletion_ids::deletions;
pub(crate) fn assert_visible(root: &Path, cid: &str) -> Result<()> {
    assert_visible_in(deletions(root)?.as_ref(), cid)
}

pub(crate) fn assert_visible_in(deleted: &BTreeSet<String>, cid: &str) -> Result<()> {
    if deleted.contains(cid) {
        Err(Error::new(
            410,
            "conversation_permanently_deleted",
            "Conversation has been permanently deleted.",
        ))
    } else {
        Ok(())
    }
}
pub fn canonical(m: &Message) -> bool {
    m.run_id.as_ref().is_some_and(|run| {
        m.id == format!("desktop-run-{}:{run}", m.role)
            && m.extra.get("runtimeProvenance").is_some_and(|p| {
                p["v"] == 1
                    && p["kind"] == "codevalanche_desktop_agent_run"
                    && p["runId"] == *run
                    && p["role"] == m.role
            })
    })
}
fn rank(m: &Message) -> u8 {
    if !canonical(m) {
        0
    } else if m.extra["runtimeProvenance"]["projectionCompleted"] == true {
        2
    } else {
        1
    }
}
fn carry(mut winner: Message, loser: &Message) -> Message {
    if rank(&winner) != 2
        && !winner.extra.contains_key("statusLabel")
        && loser.extra.contains_key("statusLabel")
        && loser.extra.contains_key("status")
    {
        for k in ["statusLabel", "status"] {
            winner.extra.insert(k.into(), loser.extra[k].clone());
        }
    }
    annotations::carry(&mut winner, loser);
    winner
}
pub(crate) fn dedupe(messages: Vec<Message>) -> Vec<Message> {
    dedupe_survivors(messages)
        .into_iter()
        .map(|(_, m)| m)
        .collect()
}
pub(super) fn dedupe_survivors(messages: Vec<Message>) -> Vec<(usize, Message)> {
    let mut messages = messages.into_iter().enumerate().collect::<Vec<_>>();
    loop {
        let len = messages.len();
        let mut result: Vec<(usize, Message)> = Vec::new();
        for (source, m) in messages {
            if let Some(i) = result.iter().position(|(_, x)| {
                x.conversation_id == m.conversation_id
                    && (x.id == m.id
                        || (x.run_id.is_some() && x.run_id == m.run_id && x.role == m.role))
            }) {
                if rank(&result[i].1) > rank(&m) {
                    result[i].1 = carry(result[i].1.clone(), &m)
                } else {
                    let loser = result.remove(i);
                    result.push((source, carry(m, &loser.1)));
                }
            } else {
                result.push((source, m))
            }
        }
        if result.len() == len {
            return result;
        }
        messages = result;
    }
}
#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-messages-private.rs"]
mod tests;

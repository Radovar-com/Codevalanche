//! Account-scoped context. Offsets and text are JavaScript UTF-16 code units.
use crate::{
    attachments::disk,
    conversations,
    messages::{self, Message},
    Context, Error, Result,
};
use codevalanche_conversation_import::JsString;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
const FILE: &str = "activity-context.json";
pub(crate) const CHANGED_ELSEWHERE: &str = "Activity context changed in another request.";
const EPOCH: &str = "1970-01-01T00:00:00.000Z";
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pin {
    pub id: String,
    pub message_id: String,
    pub label: JsString,
    pub done: bool,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Marker {
    pub id: String,
    pub message_id: String,
    pub start_offset: usize,
    pub end_offset: usize,
    pub excerpt: JsString,
    pub label: JsString,
    pub style: String,
    pub color: String,
    pub done: bool,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Recap {
    pub status: String,
    pub text: JsString,
    pub source_message_id: Option<String>,
    pub updated_at: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Conversation {
    conversation_id: String,
    notes: JsString,
    recap: Recap,
    pinned_messages: Vec<Pin>,
    markers: Vec<Marker>,
    updated_at: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account {
    account_id: String,
    project_instructions: JsString,
    conversations: Vec<Conversation>,
    updated_at: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Document {
    schema_version: u8,
    workspace_id: String,
    revision: u64,
    accounts: Vec<Account>,
    updated_at: String,
}
#[derive(Debug, Clone, Serialize)]
pub struct PinSnapshot {
    #[serde(flatten)]
    pub pin: Pin,
    pub available: bool,
}
#[derive(Debug, Clone, Serialize)]
pub struct MarkerSnapshot {
    #[serde(flatten)]
    pub marker: Marker,
    pub available: bool,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub workspace_id: String,
    pub conversation_id: String,
    pub account_id: String,
    pub revision: u64,
    pub project_instructions: JsString,
    pub notes: JsString,
    pub recap: Recap,
    pub pinned_messages: Vec<PinSnapshot>,
    pub markers: Vec<MarkerSnapshot>,
    pub updated_at: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Mutation {
    SetProjectInstructions {
        text: JsString,
    },
    SetNotes {
        text: JsString,
    },
    RefreshRecap,
    PinMessage {
        #[serde(rename = "messageId")]
        message_id: String,
    },
    UpdatePin {
        #[serde(rename = "pinId")]
        pin_id: String,
        label: Option<JsString>,
        done: Option<bool>,
    },
    UnpinMessage {
        #[serde(rename = "pinId")]
        pin_id: String,
    },
    CreateMarker {
        #[serde(rename = "markerId")]
        marker_id: Option<String>,
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "startOffset")]
        start_offset: usize,
        #[serde(rename = "endOffset")]
        end_offset: usize,
        style: String,
        color: String,
    },
    UpdateMarker {
        #[serde(rename = "markerId")]
        marker_id: String,
        label: Option<JsString>,
        done: Option<bool>,
    },
    DeleteMarker {
        #[serde(rename = "markerId")]
        marker_id: String,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Patch {
    expected_revision: u64,
    mutation: Box<serde_json::value::RawValue>,
}
fn parse_mutation(raw: &str) -> Result<Mutation> {
    let mut fields: std::collections::BTreeMap<String, Box<serde_json::value::RawValue>> =
        serde_json::from_str(raw).map_err(|_| bad("Invalid Activity context request."))?;
    let kind: String = fields
        .remove("kind")
        .and_then(|v| serde_json::from_str(v.get()).ok())
        .ok_or_else(|| bad("Invalid Activity context request."))?;
    if fields.values().any(|v| v.get() == "null") {
        return Err(bad("Invalid Activity context request."));
    }
    let source = if kind == "refresh_recap" {
        if !fields.is_empty() {
            return Err(bad("Invalid Activity context request."));
        }
        serde_json::to_string(&kind)?
    } else {
        format!(
            "{{{}:{}}}",
            serde_json::to_string(&kind)?,
            serde_json::to_string(&fields)?
        )
    };
    let mut mutation: Mutation =
        serde_json::from_str(&source).map_err(|_| bad("Invalid Activity context request."))?;
    match &mut mutation {
        Mutation::SetProjectInstructions { text } | Mutation::SetNotes { text } => {
            if text.len() > 12000 {
                return Err(bad("Invalid Activity context request."));
            }
        }
        Mutation::PinMessage { message_id } => {
            *message_id = bounded_id(message_id, "Message", 160)?
        }
        Mutation::UpdatePin {
            pin_id,
            label: next,
            ..
        } => {
            *pin_id = bounded_id(pin_id, "Pinned message", 200)?;
            if let Some(value) = next {
                *value = label(value, "Pinned message label")?
            }
        }
        Mutation::UnpinMessage { pin_id } => *pin_id = bounded_id(pin_id, "Pinned message", 200)?,
        Mutation::CreateMarker {
            marker_id,
            message_id,
            end_offset,
            style,
            color,
            ..
        } => {
            *message_id = bounded_id(message_id, "Message", 160)?;
            if let Some(id) = marker_id {
                *id = bounded_id(id, "Marker", 200)?
            }
            if *end_offset == 0
                || !["highlight", "underline"].contains(&style.as_str())
                || !["yellow", "green", "blue", "purple", "red"].contains(&color.as_str())
            {
                return Err(bad("Invalid Activity context request."));
            }
        }
        Mutation::UpdateMarker {
            marker_id,
            label: next,
            ..
        } => {
            *marker_id = bounded_id(marker_id, "Marker", 200)?;
            if let Some(value) = next {
                *value = label(value, "Marker label")?
            }
        }
        Mutation::DeleteMarker { marker_id } => *marker_id = bounded_id(marker_id, "Marker", 200)?,
        Mutation::RefreshRecap => (),
    }
    Ok(mutation)
}
fn bad(message: impl Into<String>) -> Error {
    Error::new(400, "", message)
}
fn bounded_id(id: &str, label: &str, max: usize) -> Result<String> {
    let id = id.trim();
    if id.is_empty() || id.encode_utf16().count() > max {
        Err(bad(format!("{label} id is invalid.")))
    } else {
        Ok(id.into())
    }
}
fn label(value: &JsString, name: &str) -> Result<JsString> {
    let v = value.trim();
    if v.is_empty() {
        Err(bad(format!("{name} is required.")))
    } else if v.len() > 300 {
        Err(bad(format!("{name} must be at most 300 characters.")))
    } else {
        Ok(v)
    }
}
fn authority(
    ctx: &Context,
    wid: &str,
    cid: &str,
    action: &str,
) -> Result<(std::path::PathBuf, String, String)> {
    let account = bounded_id(&ctx.projects.owner_id, "Account", 120)?;
    let cid = messages::normalize_id(cid);
    ctx.workspace(wid, action)?;
    if conversations::get_import(ctx, wid, &cid)?.is_none() {
        return Err(Error::new(404, "", "Activity context was not found."));
    }
    Ok((ctx.creator_root(wid, action)?, account, cid))
}
fn empty_conversation(cid: &str, now: &str) -> Conversation {
    Conversation {
        conversation_id: cid.into(),
        notes: JsString::default(),
        recap: Recap {
            status: "empty".into(),
            text: JsString::default(),
            source_message_id: None,
            updated_at: now.into(),
        },
        pinned_messages: vec![],
        markers: vec![],
        updated_at: now.into(),
    }
}
fn valid_date(value: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(value).is_ok()
}
fn validate(doc: &Document, wid: &str) -> Result<()> {
    let invalid = || {
        Error::new(
            500,
            "activity_context_invalid",
            "Invalid Activity context document.",
        )
    };
    if doc.schema_version != 1
        || doc.workspace_id != wid
        || doc.revision > 9_007_199_254_740_991
        || doc.accounts.len() > 100
        || !valid_date(&doc.updated_at)
    {
        return Err(invalid());
    }
    // The document's zod schema: string limits count code points.
    for a in &doc.accounts {
        if a.account_id.is_empty()
            || a.account_id.chars().count() > 120
            || a.project_instructions.code_points() > 12000
            || a.conversations.len() > 500
            || !valid_date(&a.updated_at)
        {
            return Err(invalid());
        }
        for c in &a.conversations {
            if c.conversation_id.is_empty()
                || c.conversation_id.chars().count() > 160
                || c.notes.code_points() > 12000
                || c.pinned_messages.len() > 50
                || c.markers.len() > 100
                || !valid_date(&c.updated_at)
                || !valid_date(&c.recap.updated_at)
            {
                return Err(invalid());
            }
            match c.recap.status.as_str() {
                "empty" if c.recap.text.is_empty() && c.recap.source_message_id.is_none() => (),
                "ready"
                    if !c.recap.text.is_empty()
                        && c.recap.text.code_points() <= 4000
                        && c.recap
                            .source_message_id
                            .as_ref()
                            .is_some_and(|s| !s.is_empty() && s.chars().count() <= 160) =>
                {
                    ()
                }
                _ => return Err(invalid()),
            }
            for p in &c.pinned_messages {
                if p.id.is_empty()
                    || p.id.chars().count() > 200
                    || p.message_id.is_empty()
                    || p.message_id.chars().count() > 160
                    || p.label.is_empty()
                    || p.label.code_points() > 300
                    || !valid_date(&p.created_at)
                    || !valid_date(&p.updated_at)
                {
                    return Err(invalid());
                }
            }
            for m in &c.markers {
                if m.id.is_empty()
                    || m.id.chars().count() > 200
                    || m.message_id.is_empty()
                    || m.message_id.chars().count() > 160
                    || m.excerpt.is_empty()
                    || m.excerpt.code_points() > 1000
                    || m.label.is_empty()
                    || m.label.code_points() > 300
                    || m.end_offset == 0
                    || !["highlight", "underline"].contains(&m.style.as_str())
                    || !["yellow", "green", "blue", "purple", "red"].contains(&m.color.as_str())
                    || !valid_date(&m.created_at)
                    || !valid_date(&m.updated_at)
                {
                    return Err(invalid());
                }
            }
        }
    }
    Ok(())
}
fn load(root: &std::path::Path, wid: &str) -> Result<Document> {
    let path = disk::path(root, FILE, false)?;
    let doc = match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
            Error::new(
                500,
                "activity_context_invalid",
                "Invalid Activity context document.",
            )
        })?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Document {
            schema_version: 1,
            workspace_id: wid.into(),
            revision: 0,
            accounts: vec![],
            updated_at: EPOCH.into(),
        },
        Err(e) => return Err(e.into()),
    };
    validate(&doc, wid)?;
    Ok(doc)
}
fn snapshot(doc: &Document, account: &str, cid: &str, messages: &[Message]) -> Snapshot {
    let a = doc.accounts.iter().find(|a| a.account_id == account);
    let c = a.and_then(|a| a.conversations.iter().find(|c| c.conversation_id == cid));
    let pinned_messages = c
        .map(|c| {
            c.pinned_messages
                .iter()
                .map(|p| PinSnapshot {
                    pin: p.clone(),
                    available: messages.iter().any(|m| m.id == p.message_id),
                })
                .collect()
        })
        .unwrap_or_default();
    let markers = c
        .map(|c| {
            c.markers
                .iter()
                .map(|mark| MarkerSnapshot {
                    marker: mark.clone(),
                    available: messages
                        .iter()
                        .find(|m| m.id == mark.message_id)
                        .is_some_and(|m| {
                            m.body.slice(mark.start_offset, mark.end_offset) == mark.excerpt
                        }),
                })
                .collect()
        })
        .unwrap_or_default();
    Snapshot {
        workspace_id: doc.workspace_id.clone(),
        conversation_id: cid.into(),
        account_id: account.into(),
        revision: doc.revision,
        project_instructions: a
            .map(|a| a.project_instructions.clone())
            .unwrap_or_default(),
        notes: c.map(|c| c.notes.clone()).unwrap_or_default(),
        recap: c.map(|c| c.recap.clone()).unwrap_or_else(|| Recap {
            status: "empty".into(),
            text: JsString::default(),
            source_message_id: None,
            updated_at: doc.updated_at.clone(),
        }),
        pinned_messages,
        markers,
        updated_at: c
            .map(|c| &c.updated_at)
            .or_else(|| a.map(|a| &a.updated_at))
            .unwrap_or(&doc.updated_at)
            .clone(),
    }
}
pub fn read(ctx: &Context, wid: &str, cid: &str) -> Result<Snapshot> {
    let (root, account, cid) = authority(ctx, wid, cid, "workspace.read")?;
    let doc = load(&root, wid)?;
    Ok(snapshot(
        &doc,
        &account,
        &cid,
        &messages::list(ctx, wid, &cid)?,
    ))
}
pub fn mutate_raw(ctx: &Context, wid: &str, cid: &str, source: &str) -> Result<Snapshot> {
    let patch: Patch =
        serde_json::from_str(source).map_err(|_| bad("Invalid Activity context request."))?;
    if patch.expected_revision > 9_007_199_254_740_991 {
        return Err(bad("Invalid Activity context request."));
    }
    let mutation = parse_mutation(patch.mutation.get())?;
    let (root, account, cid) = authority(ctx, wid, cid, "workspace.edit")?;
    disk::with_ledger_lock(&root, FILE, || {
        let mut doc = load(&root, wid)?;
        if doc.revision != patch.expected_revision {
            return Err(
                Error::new(409, "", CHANGED_ELSEWHERE)
                    .with_details(json!({"currentRevision":doc.revision})),
            );
        }
        let now = ctx.now()?;
        let messages = messages::list(ctx, wid, &cid)?;
        let ai = doc
            .accounts
            .iter()
            .position(|a| a.account_id == account)
            .unwrap_or(doc.accounts.len());
        if ai == doc.accounts.len() {
            doc.accounts.push(Account {
                account_id: account.clone(),
                project_instructions: JsString::default(),
                conversations: vec![],
                updated_at: now.clone(),
            })
        }
        let a = &mut doc.accounts[ai];
        let ci = a
            .conversations
            .iter()
            .position(|c| c.conversation_id == cid)
            .unwrap_or(a.conversations.len());
        if ci == a.conversations.len() {
            a.conversations.push(empty_conversation(&cid, &now))
        }
        let c = &mut a.conversations[ci];
        let source_message = |id: &str| -> Result<&Message> {
            let id = bounded_id(id, "Message", 160)?;
            messages
                .iter()
                .find(|m| m.id == id)
                .ok_or_else(|| Error::new(404, "", "Activity context was not found."))
        };
        match mutation {
            Mutation::SetProjectInstructions { text } => {
                if text.len() > 12000 {
                    return Err(bad(
                        "Project instructions must be at most 12000 characters.",
                    ));
                }
                a.project_instructions = text;
                c.updated_at = now.clone()
            }
            Mutation::SetNotes { text } => {
                if text.len() > 12000 {
                    return Err(bad("Notes must be at most 12000 characters."));
                }
                c.notes = text;
                c.updated_at = now.clone()
            }
            Mutation::RefreshRecap => {
                let source = messages
                    .iter()
                    .rev()
                    .find(|m| m.role == "assistant")
                    .or_else(|| messages.last());
                c.recap = source
                    .map(|m| Recap {
                        status: "ready".into(),
                        text: m.body.trim().slice(0, 4000),
                        source_message_id: Some(m.id.clone()),
                        updated_at: now.clone(),
                    })
                    .unwrap_or_else(|| Recap {
                        status: "empty".into(),
                        text: JsString::default(),
                        source_message_id: None,
                        updated_at: now.clone(),
                    });
                c.updated_at = now.clone()
            }
            Mutation::PinMessage { message_id } => {
                let m = source_message(&message_id)?;
                if !c.pinned_messages.iter().any(|p| p.message_id == m.id) {
                    if c.pinned_messages.len() >= 50 {
                        return Err(bad("Activity context supports at most 50 pinned messages."));
                    }
                    c.pinned_messages.push(Pin {
                        id: format!("pin_{}", m.id),
                        message_id: m.id.clone(),
                        label: m.title.trim().slice(0, 300),
                        done: false,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                    });
                    c.updated_at = now.clone()
                }
            }
            Mutation::UnpinMessage { pin_id } => {
                c.pinned_messages.retain(|p| p.id != pin_id);
                c.updated_at = now.clone()
            }
            Mutation::UpdatePin {
                pin_id,
                label: next_label,
                done,
            } => {
                let id = bounded_id(&pin_id, "Pinned message", 200)?;
                let p = c
                    .pinned_messages
                    .iter_mut()
                    .find(|p| p.id == id)
                    .ok_or_else(|| Error::new(404, "", "Activity context was not found."))?;
                if let Some(v) = next_label {
                    p.label = label(&v, "Pinned message label")?
                }
                if let Some(v) = done {
                    p.done = v
                }
                p.updated_at = now.clone();
                c.updated_at = now.clone()
            }
            Mutation::CreateMarker {
                marker_id,
                message_id,
                start_offset,
                end_offset,
                style,
                color,
            } => {
                let m = source_message(&message_id)?;
                if end_offset <= start_offset || end_offset > m.body.len() {
                    return Err(bad(
                        "Marker offsets must select a real range in the source message.",
                    ));
                }
                if c.markers.len() >= 100 {
                    return Err(bad("Activity context supports at most 100 markers."));
                }
                if !["highlight", "underline"].contains(&style.as_str())
                    || !["yellow", "green", "blue", "purple", "red"].contains(&color.as_str())
                {
                    return Err(bad("Invalid Activity context request."));
                }
                let id = bounded_id(
                    &marker_id.unwrap_or_else(|| format!("marker_{}", ctx.next_id())),
                    "Marker",
                    200,
                )?;
                if c.markers.iter().any(|m| m.id == id) {
                    return Err(bad("Marker id already exists."));
                }
                let excerpt = m.body.slice(start_offset, end_offset);
                c.markers.push(Marker {
                    id,
                    message_id: m.id.clone(),
                    start_offset,
                    end_offset,
                    label: excerpt.slice(0, 300),
                    excerpt,
                    style,
                    color,
                    done: false,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                });
                c.updated_at = now.clone()
            }
            Mutation::UpdateMarker {
                marker_id,
                label: next_label,
                done,
            } => {
                let id = bounded_id(&marker_id, "Marker", 200)?;
                let m = c
                    .markers
                    .iter_mut()
                    .find(|m| m.id == id)
                    .ok_or_else(|| Error::new(404, "", "Activity context was not found."))?;
                if let Some(v) = next_label {
                    m.label = label(&v, "Marker label")?
                }
                if let Some(v) = done {
                    m.done = v
                }
                m.updated_at = now.clone();
                c.updated_at = now.clone()
            }
            Mutation::DeleteMarker { marker_id } => {
                c.markers.retain(|m| m.id != marker_id);
                c.updated_at = now.clone()
            }
        }
        a.updated_at = now.clone();
        doc.updated_at = now;
        doc.revision = doc
            .revision
            .checked_add(1)
            .filter(|r| *r <= 9_007_199_254_740_991)
            .ok_or_else(|| bad("Activity context revision is invalid."))?;
        validate(&doc, wid)?;
        let mut bytes = serde_json::to_vec_pretty(&doc)?;
        bytes.push(b'\n');
        disk::write(&root, FILE, &bytes)?;
        Ok(snapshot(&doc, &account, &cid, &messages))
    })
}

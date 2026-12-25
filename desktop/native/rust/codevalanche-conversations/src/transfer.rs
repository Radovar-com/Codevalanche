use crate::{
    conversations, copies,
    http::{Request, Response},
    messages, projection,
    routes::{MatchedRoute, RouteId, TRANSFER_JSON_BYTES},
    services::NativeServices,
    Context, Error, Result,
};
use codevalanche_conversation_import::JsString;
use codevalanche_projects::files::lease::DirectoryLease;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const FORMAT: &str = "codevalanche.conversation.v1";
const ID_PREFIX: &str = "cwc_transfer_";

pub(crate) fn is_transfer_id(id: &str) -> bool {
    id.strip_prefix(ID_PREFIX).is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    format: String,
    transcript: Transcript,
    sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Transcript {
    title: JsString,
    messages: Vec<TransferMessage>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferMessage {
    role: String,
    title: JsString,
    body: JsString,
    created_at: String,
}

fn message_id(index: usize) -> String {
    format!("conversation-transfer:{index:08}")
}

impl TransferMessage {
    fn in_conversation(&self, id: &str, index: usize) -> messages::Message {
        messages::Message {
            id: message_id(index),
            conversation_id: id.into(),
            role: self.role.clone(),
            title: self.title.clone(),
            body: self.body.clone(),
            created_at: self.created_at.clone(),
            model_id: JsString::default(),
            run_id: None,
            run_status: None,
            origin_conversation_id: None,
            steer_segment_lead: None,
            extra: Default::default(),
        }
    }
}

fn invalid() -> Error {
    Error::new(
        400,
        "conversation_transfer_invalid",
        "Invalid conversation transfer file.",
    )
}

impl Transcript {
    fn validate(&self) -> Result<()> {
        if self.title.trim().is_empty()
            || self.title.len() > 120
            || self
                .messages
                .windows(2)
                .any(|w| w[0].created_at > w[1].created_at)
        {
            return Err(invalid());
        }
        for row in &self.messages {
            messages::validate(&mut row.in_conversation("transfer", 0)).map_err(|_| invalid())?;
        }
        Ok(())
    }
}

impl Archive {
    fn create(transcript: Transcript) -> Result<Self> {
        transcript.validate().map_err(|_| {
            Error::new(
                422,
                "conversation_transfer_unrepresentable",
                "The conversation cannot be exported in the transfer format.",
            )
        })?;
        let sha256 = messages::journal::hash(serde_json::to_vec(&transcript)?);
        Ok(Self {
            format: FORMAT.into(),
            transcript,
            sha256,
        })
    }

    fn read(body: &[u8]) -> Result<Self> {
        let file: Self = serde_json::from_slice(body).map_err(|_| invalid())?;
        if file.format != FORMAT
            || file.sha256 != messages::journal::hash(serde_json::to_vec(&file.transcript)?)
        {
            return Err(invalid());
        }
        file.transcript.validate()?;
        Ok(file)
    }
}

fn export(ctx: &Context, wid: &str, cid: &str, services: &dyn NativeServices) -> Result<Response> {
    let workspace = ctx.workspace(wid, "workspace.read")?;
    let Some(conversation) = conversations::get_import(ctx, wid, cid)? else {
        return Err(Error::new(
            404,
            "conversation_not_found",
            "Conversation not found.",
        ));
    };
    let evidence = services.archive_services().evidence;
    if evidence
        .active_conversation_ids(ctx, &workspace)?
        .iter()
        .any(|active| active == cid)
    {
        return Err(Error::new(
            409,
            "conversation_transfer_active",
            "The conversation has an active run.",
        ));
    }
    let report = projection::report(
        ctx,
        wid,
        cid,
        &projection::ReportOptions {
            entry_limit: None,
            ..Default::default()
        },
        services.projection(),
    )?;
    let rows = report
        .entries
        .into_iter()
        .filter_map(|entry| {
            let role = match entry.kind.as_str() {
                "user" => "user",
                "agent" => "assistant",
                _ => return None,
            };
            Some(TransferMessage {
                role: role.into(),
                title: copies::wide(&entry.title),
                body: copies::wide(&entry.body),
                created_at: entry.created_at,
            })
        })
        .collect();
    let file = Archive::create(Transcript {
        title: copies::wide(&conversation.title).slice(0, 120),
        messages: rows,
    })?;
    let bytes = serde_json::to_vec(&file)?;
    if bytes.len() > TRANSFER_JSON_BYTES {
        return Err(Error::new(
            413,
            "conversation_transfer_too_large",
            "The conversation exceeds the transfer file size limit.",
        ));
    }
    Ok(Response::bytes(200, bytes, "application/json"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview<'a> {
    title: &'a JsString,
    messages: Vec<&'a TransferMessage>,
    total: usize,
    pending: usize,
    will_create_conversation: bool,
}

struct ImportPlan<'a> {
    published: bool,
    pending: Vec<(usize, &'a TransferMessage)>,
}

fn plan<'a>(
    ctx: &Context,
    wid: &str,
    cid: &str,
    transcript: &'a Transcript,
) -> Result<ImportPlan<'a>> {
    let published = conversations::get_import(ctx, wid, cid)?.is_some();
    let existing: HashSet<_> = if published {
        messages::list(ctx, wid, cid)?
            .into_iter()
            .map(|message| message.id)
            .collect()
    } else {
        HashSet::new()
    };
    let pending = transcript
        .messages
        .iter()
        .enumerate()
        .filter(|(index, _)| !existing.contains(&message_id(*index)))
        .collect();
    Ok(ImportPlan { published, pending })
}

fn import(ctx: &Context, wid: &str, body: &[u8], preview: bool) -> Result<Response> {
    let action = if preview {
        "workspace.read"
    } else {
        "workspace.edit"
    };
    let root = ctx.metadata_root(wid, action)?;
    let file = Archive::read(body)?;
    let id = format!(
        "{ID_PREFIX}{}",
        messages::journal::hash(format!("{wid}\0{FORMAT}:{}", file.sha256))
    );
    let total = file.transcript.messages.len();

    if preview {
        let planned = plan(ctx, wid, &id, &file.transcript)?;
        let pending = planned.pending.len();
        return Response::json(
            200,
            &Preview {
                title: &file.transcript.title,
                messages: planned
                    .pending
                    .into_iter()
                    .map(|(_, message)| message)
                    .collect(),
                total,
                pending,
                will_create_conversation: !planned.published,
            },
        );
    }

    // Serialize imports of this archive before checking and publishing rows.
    let _lease = DirectoryLease::ledger(
        &ctx.projects,
        &root,
        &format!(".creator/{id}.transfer.lock"),
        "conversation_transfer_lock_held",
    )?;
    let planned = plan(ctx, wid, &id, &file.transcript)?;
    let created_conversation = !planned.published;
    let pending: Vec<_> = planned
        .pending
        .into_iter()
        .map(|(index, message)| message.in_conversation(&id, index))
        .collect();
    if created_conversation || !pending.is_empty() {
        messages::publish_transfer(ctx, wid, &id, file.transcript.title, &pending)?;
    }
    Response::json(
        200,
        &serde_json::json!({
            "conversationId": id, "total": total, "pending": 0, "imported": pending.len(),
            "createdConversation": created_conversation,
        }),
    )
}

pub(crate) fn handle(
    ctx: &Context,
    route: &MatchedRoute,
    request: &Request<'_>,
    services: &dyn NativeServices,
) -> Result<Response> {
    let wid = route.workspace_id.as_deref().unwrap_or_default();
    let outcome = match route.definition.id {
        RouteId::ConversationExport => export(
            ctx,
            wid,
            route.conversation_id.as_deref().unwrap_or_default(),
            services,
        ),
        RouteId::ConversationImportPreview => import(ctx, wid, request.body, true),
        RouteId::ConversationImport => import(ctx, wid, request.body, false),
        _ => unreachable!("only conversation transfer routes"),
    };
    Ok(outcome.unwrap_or_else(Response::from_error).no_store())
}

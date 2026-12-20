//! Workspace conversation HTTP composition. Stores and runtime evidence keep
//! their existing owners; request JSON cannot install either authority.
use crate::{
    activity_context, attachments, conversations, goals,
    http::{Request, Response},
    imports::http::Body,
    messages, projection,
    routes::{self, RouteId},
    search,
    services::NativeServices,
    Context, Error, Result,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use codevalanche_conversation_import::JsString;
use serde::Serialize;
use serde_json::{json, Value};

const CONVERSATION_LIST_REVISION: &str = "x-codevalanche-conversation-list-revision";
const CONVERSATION_LIST_STORAGE_STAMP: &str = "x-codevalanche-conversation-list-storage-stamp";

pub fn handle(
    ctx: &Context,
    request: &Request<'_>,
    services: &dyn NativeServices,
) -> Result<Response> {
    let matched = routes::resolve(request.path).ok_or_else(|| Error::new(404, "", "Not found."))?;
    let wid = matched
        .workspace_id
        .as_deref()
        .ok_or_else(|| Error::new(404, "", "Not found."))?;
    if !matched.allows(request.method) {
        return Response::json(405, &json!({"ok":false,"error":"Method not allowed"}));
    }
    let action = match (matched.definition.id, request.method) {
        (RouteId::Conversations | RouteId::Goals | RouteId::ConversationImport, "POST") => "agent.run",
        (RouteId::ConversationImportPreview, _) | (_, "GET" | "HEAD") => "workspace.read",
        _ => "workspace.edit",
    };
    services.authorize(ctx, action)?;
    if request.body.len() > matched.body_limit(request.method) {
        return Response::json(
            413,
            &json!({"ok":false,"error":"Request body is too large."}),
        );
    }
    if matches!(matched.definition.id, RouteId::ConversationExport | RouteId::ConversationImport | RouteId::ConversationImportPreview) {
        return crate::transfer::handle(ctx, &matched, request, services);
    }
    if matched.definition.id == RouteId::ChatAttachments && request.method == "POST" {
        if let Some(response) = services.upload_admission(ctx)? {
            return Ok(response);
        }
    }
    let cid = messages::normalize_id(matched.conversation_id.as_deref().unwrap_or(""));
    // The retired General (or a blank id) is no chat: it is not found.
    if matched.conversation_id.is_some() && (cid.is_empty() || messages::is_retired_general(&cid)) {
        return Err(Error::new(404, "conversation_not_found", "Conversation not found."));
    }
    let body = Body::parse(request.body);
    let empty = Body::empty();
    let input = body.as_ref().unwrap_or(&empty);
    if let Some(response) = validate_request(matched.definition.id, request, body.as_ref(), input)?
    {
        return Ok(response);
    }
    let operation = (|| -> Result<Response> {
        match (matched.definition.id, request.method) {
            (RouteId::Conversations, "GET") => list(ctx, wid, request, services),
            (RouteId::Conversations, "POST") => {
                if body.is_none() {
                    return malformed("Invalid conversation request.");
                }
                let raw = create_input(input)?;
                let row = conversations::create_raw(ctx, wid, &raw)?;
                envelope(201, "conversation", &row)
            }
            (RouteId::ConversationById, "PATCH") => {
                if body.is_none() {
                    return malformed("Invalid conversation update.");
                }
                let raw = update_input(ctx, input)?;
                let archived = bool_field(input, "archived");
                let guard = if let Some(archived) = archived {
                    Some(services.conversation_mutation().reserve(
                        ctx,
                        wid,
                        &cid,
                        if archived {
                            "conversation-archived"
                        } else {
                            "conversation-unarchived"
                        },
                        archived
                            && text(input, "archiveReason").as_deref() == Some("auto_inactive"),
                    )?)
                } else {
                    None
                };
                if let Some(g) = &guard {
                    g.check_current()?;
                }
                let expected = request.header(CONVERSATION_LIST_REVISION).filter(|value| {
                    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
                });
                let (row, confirmation) = conversations::update_raw_with_list_revision(ctx, wid, &cid, &raw, expected)?;
                if archived == Some(true) {
                    services
                        .conversation_mutation()
                        .retire_retained_and_cancel_wakes(ctx, wid, &cid)?;
                }
                let mut response = envelope(200, "conversation", &row)?;
                if let Some(confirmation) = confirmation {
                    response.headers.insert(CONVERSATION_LIST_REVISION.into(), confirmation.revision);
                    response.headers.insert(CONVERSATION_LIST_STORAGE_STAMP.into(), confirmation.storage_stamp);
                }
                Ok(response)
            }
            (RouteId::ConversationById, "DELETE") => {
                let guard = services.conversation_mutation().reserve(
                    ctx,
                    wid,
                    &cid,
                    "conversation-deleted",
                    false,
                )?;
                guard.check_current()?;
                // Delete is permanent (Maintainer, 13 Nov 2026): stop its running
                // turns and wake-ups first, then erase its data; only a
                // tombstone stays. Then its owners (queue, Missions) follow.
                services
                    .conversation_mutation()
                    .retire_retained_and_cancel_wakes(ctx, wid, &cid)?;
                let erased = crate::archive::erase::erase(ctx, wid, &cid)?;
                services.conversation_mutation().conversation_erased(ctx, wid, &cid);
                Response::json(200, &json!({"ok":true,"erased":erased}))
            }
            (RouteId::Messages, "POST") => {
                let rows = parse_messages(input, &cid)?;
                let result =
                    messages::append_client(ctx, wid, &cid, &rows, services.message_evidence())?;
                #[derive(Serialize)]
                struct Envelope<'a> {
                    ok: bool,
                    messages: &'a [messages::Message],
                }
                Response::json(
                    if result.is_empty() { 200 } else { 201 },
                    &Envelope {
                        ok: true,
                        messages: &result,
                    },
                )
            }
            (RouteId::Messages, "DELETE") => {
                let run = text(input, "runId")
                    .filter(|s| !s.is_empty() && s.chars().count() <= 160)
                    .ok_or_else(|| {
                        Error::new(400, "", "Invalid conversation messages delete request.")
                    })?;
                services.message_evidence().ensure_send_prompts(ctx, wid, &cid)?;
                let removed = messages::remove_runs(ctx, wid, &cid, &[run])?;
                Response::json(200, &json!({"ok":true,"removedCount":removed.len()}))
            }
            (RouteId::ActivityContext, "GET") => {
                let snapshot = activity_context::read(ctx, wid, &cid)?;
                typed_envelope(200, "context", &snapshot)
            }
            (RouteId::ActivityContext, "PATCH") => {
                if body.is_none() {
                    return malformed("Invalid Activity context request.");
                }
                let snapshot =
                    activity_context::mutate_raw(ctx, wid, &cid, &context_input(input)?)?;
                typed_envelope(200, "context", &snapshot)
            }
            (RouteId::Fork, "POST") => {
                ctx.workspace(wid, "workspace.edit")?;
                services.projection().sources(ctx, wid, &cid)?;
                let row = projection::fork_raw(
                    ctx,
                    wid,
                    &cid,
                    &select(input, &["title", "sourceMessageId", "sideChat"]),
                    services.projection(),
                )?;
                envelope(201, "conversation", &row)
            }
            (RouteId::Goals, "GET") => {
                let result = goals::list(ctx, wid, &cid, true)?;
                merge_ok(200, result)
            }
            (RouteId::Goals, "POST") => {
                let value: Value = serde_json::from_str(input.raw.get())?;
                let result = goals::action(ctx, wid, &cid, &value, services.goal_evidence())?;
                merge_ok(
                    if text(input, "action").as_deref() == Some("set_goal") {
                        201
                    } else {
                        200
                    },
                    result,
                )
            }
            (RouteId::Conversation, "GET") => {
                let cid = request
                    .query
                    .get("conversationId")
                    .map(String::as_str)
                    .unwrap_or("");
                if messages::normalize_id(cid).is_empty() || messages::is_retired_general(cid) {
                    return Err(Error::new(404, "conversation_not_found", "Conversation not found."));
                }
                let send_prompts = if cid != "draft-new" && messages::normalize_id(cid) == cid {
                    services.message_evidence().recover_finished_replies_on_startup(ctx);
                    services.message_evidence().read_send_prompts(ctx, wid, cid)?
                } else { Vec::new() };
                if request.query.get("slice").is_some_and(|s| s == "1") {
                    let page = projection::PageRequest {
                        limit: positive_prefix(request.query.get("limit")),
                        before: positive_prefix(request.query.get("before")),
                        default_limit: Some(120),
                        before_entry_id: request.query.get("beforeEntryId").cloned(),
                        before_entry_created_at: request.query.get("beforeCreatedAt").cloned(),
                        if_revision: request.query.get("ifRevision").cloned(),
                    };
                    let owner = services.projection();
                    let witness = request.header(projection::slice_witness::HEADER).filter(|token| {
                        send_prompts.is_empty() && owner.supports_slice_witness() && page.limit == Some(80) && page.before.is_none()
                            && page.before_entry_id.is_none() && page.before_entry_created_at.is_none()
                            && page.if_revision.is_none() && cid != "draft-new" && messages::normalize_id(cid) == cid
                            && (*token == "capture" || token.len() == 36 && uuid::Uuid::parse_str(token).is_ok())
                    });
                    let (answer, revision) = if let Some((token, scope)) = witness
                        .and_then(|token| projection::slice_witness::Scope::read(ctx, wid, cid).map(|scope| (token, scope)))
                    {
                        if let Some(probes) = projection::slice_witness::current(&scope, token) {
                            let mut response = Response::json(200, &json!({"ok":true,"unchanged":true}))?.no_store();
                            response.headers.insert(projection::slice_witness::PROBES_HEADER.into(), probes.to_string());
                            return Ok(response);
                        }
                        projection::slice_witness::capture(scope, || projection::slice(ctx, wid, cid, &page, owner))?
                    } else {
                        (projection::slice_with_send_prompts(ctx, wid, cid, &page, owner, &send_prompts)?, None)
                    };
                    let mut response = Response::raw_json(
                        200,
                        format!(
                            "{{\"ok\":true,\"slice\":{},\"revision\":{},\"page\":{}}}",
                            serde_json::to_string(&answer.slice)?,
                            serde_json::to_string(&answer.revision)?,
                            serde_json::to_string(&answer.page)?
                        ),
                    )
                    ?.no_store();
                    if let Some(revision) = revision { response.headers.insert(projection::slice_witness::HEADER.into(), revision); }
                    Ok(response)
                } else {
                    let report = projection::report_with_send_prompts(
                        ctx,
                        wid,
                        cid,
                        &projection::ReportOptions {
                            include_readiness: true,
                            ..Default::default()
                        },
                        services.projection(),
                        &send_prompts,
                    )?;
                    typed_envelope(200, "report", &report)
                }
            }
            (RouteId::Report, "GET") => {
                let send_prompts = services.message_evidence().read_send_prompts(ctx, wid, &cid)?;
                let report = projection::report_with_send_prompts(
                    ctx,
                    wid,
                    &cid,
                    &projection::ReportOptions::default(),
                    services.projection(),
                    &send_prompts,
                )?;
                let source = services.projection().sources(ctx, wid, &cid)?;
                let history = source
                    .legacy_agent_loop_runs()
                    .into_iter()
                    .filter(|r| match r.get("conversationId").string() {
                        Some(raw) => String::from_utf16(raw.units())
                            .is_ok_and(|text| messages::normalize_id(&text) == cid),
                        None => false,
                    })
                    .rev()
                    .collect::<Vec<_>>();
                Response::raw_json(
                    200,
                    format!(
                        "{{\"ok\":true,\"report\":{},\"agentLoopHistory\":{}}}",
                        serde_json::to_string(&report)?,
                        serde_json::to_string(&history)?
                    ),
                )
            }
            (RouteId::Handoff, "GET") => {
                let source = projection::handoff(ctx, wid, &cid, services.projection())?;
                typed_envelope(200, "source", &source).map(Response::no_store)
            }
            (RouteId::Search, "GET") => {
                let query = request
                    .query
                    .get("q")
                    .filter(|s| !s.is_empty() && s.chars().count() <= 200)
                    .ok_or_else(|| Error::new(400, "", "Invalid conversation search request."))?;
                let limit = request
                    .query
                    .get("limit")
                    .map(|v| js_number(v) as usize)
                    .unwrap_or(50);
                merge_ok(
                    200,
                    search::search_with_steps(
                        ctx,
                        wid,
                        query,
                        limit,
                        request.query.get("cursor").map(String::as_str),
                        Some(services.message_evidence()),
                    )?,
                )
            }
            (RouteId::ChatAttachments, "POST") => {
                if body.is_none() {
                    return malformed("Invalid chat attachment upload request");
                }
                let data: Value = serde_json::from_str(&select(
                    input,
                    &[
                        "batchId",
                        "fileName",
                        "mimeType",
                        "contentBase64",
                        "removedAttachmentIds",
                    ],
                ))?;
                let attachment = attachments::upload(ctx, wid, &data)?;
                Response::json(201, &json!({"ok":true,"attachment":attachment}))
            }
            (RouteId::ChatAttachments, "GET") => {
                let id = request
                    .query
                    .get("attachmentId")
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| Error::new(400, "", "attachmentId is required"))?;
                asset(attachments::read(
                    ctx,
                    wid,
                    id,
                    request.header("sec-fetch-dest"),
                )?)
            }
            (RouteId::GeneratedAttachments, "GET") => {
                let id = request
                    .query
                    .get("id")
                    .map(|s| s.trim())
                    .filter(|s| s.chars().count() <= 256)
                    .unwrap_or("");
                asset(attachments::read_generated(
                    ctx,
                    wid,
                    id,
                    &ctx.projects.profile_dir.join("generated-images"),
                    request.header("sec-fetch-dest"),
                )?)
            }
            (RouteId::GeneratedAttachments, "POST") => attachments::pick(ctx, wid, request),
            (RouteId::ProducedAttachments, "GET") => {
                let path = request.query.get("path").map(|s| s.trim()).unwrap_or("");
                // COR-media (1.1.78.6): video and audio answer the player's byte ranges.
                let (status, produced) = attachments::read_produced_range(
                    ctx,
                    wid,
                    path,
                    request.header("sec-fetch-dest"),
                    request.header("range"),
                )?;
                let mut response = asset(produced)?;
                response.status = status;
                Ok(response)
            }
            _ => Response::json(405, &json!({"ok":false,"error":"Method not allowed"})),
        }
    })();
    match operation {
        Ok(response) => Ok(response),
        Err(error) => failure(matched.definition.id, request.method, error),
    }
}
fn asset(asset: attachments::Asset) -> Result<Response> {
    Ok(Response {
        status: 200,
        headers: asset.headers,
        body: asset.bytes,
    })
}
fn typed_envelope<T: Serialize>(status: u16, key: &str, value: &T) -> Result<Response> {
    envelope(status, key, &serde_json::to_string(value)?)
}
fn envelope(status: u16, key: &str, raw: &str) -> Result<Response> {
    Response::raw_json(
        status,
        format!("{{\"ok\":true,{}:{raw}}}", serde_json::to_string(key)?),
    )
}
fn merge_ok(status: u16, value: Value) -> Result<Response> {
    let mut fields = serde_json::Map::new();
    fields.insert("ok".into(), json!(true));
    if let Value::Object(values) = value {
        fields.extend(values);
    }
    Response::json(status, &Value::Object(fields))
}
fn malformed(error: &str) -> Result<Response> {
    Response::json(
        400,
        &json!({"ok":false,"error":error,"issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}),
    )
}
fn text(body: &Body, key: &str) -> Option<String> {
    body.field(key)?
        .string()
        .and_then(|s| String::from_utf16(s.units()).ok())
}
fn bool_field(body: &Body, key: &str) -> Option<bool> {
    body.field(key)
        .filter(|v| v.kind() == "boolean")
        .map(|v| v.raw.get() == "true")
}
fn select(body: &Body, keys: &[&str]) -> String {
    format!(
        "{{{}}}",
        keys.iter()
            .filter_map(|key| body.field(key).map(|v| format!(
                "{}:{}",
                serde_json::to_string(key).expect("schema field"),
                v.raw.get()
            )))
            .collect::<Vec<_>>()
            .join(",")
    )
}
fn positive_prefix(value: Option<&String>) -> Option<usize> {
    let raw = JsString::from(value?).trim_start();
    let text = String::from_utf16(raw.units()).ok()?;
    let value = text.strip_prefix('+').unwrap_or(&text);
    let digits = value
        .chars()
        .take_while(char::is_ascii_digit)
        .collect::<String>();
    digits
        .parse::<u128>()
        .ok()
        .filter(|n| *n > 0)
        .map(|n| n.min(usize::MAX as u128) as usize)
}
fn create_input(body: &Body) -> Result<String> {
    let supplied = body.field("title").and_then(|v| v.string());
    let source = if supplied.is_some() {
        if bool_field(body, "titleIsPlaceholder") == Some(true) {
            "default"
        } else {
            "user"
        }
    } else {
        "default"
    };
    let derived = if supplied.is_none() {
        body.field("initialPrompt")
            .and_then(|v| v.string())
            .and_then(|s| prompt_title(&s))
    } else {
        None
    };
    let source = if derived.is_some() { "prompt" } else { source };
    let mut fields = vec![format!(
        "\"titleSource\":{}",
        serde_json::to_string(source)?
    )];
    if let Some(title) = supplied.or(derived) {
        fields.push(format!("\"title\":{}", title.to_json()));
    }
    for key in ["projectlessTask", "sideChat", "coordinator"] {
        if let Some(value) = body.field(key) {
            fields.push(format!(
                "{}:{}",
                serde_json::to_string(key)?,
                value.raw.get()
            ));
        }
    }
    for (key, max) in [
        ("modelId", 160),
        ("reasoningEffort", 64),
        ("permissionMode", 256),
        ("idempotencyKey", 200),
    ] {
        if let Some(value) = body.field(key).filter(|value| {
            value.kind() == "null" || value.string().is_some_and(|s| !s.is_empty() && s.len() <= max)
        }) {
            fields.push(format!("{}:{}", serde_json::to_string(key)?, value.raw.get()));
        }
    }
    conversations::preference::create_fields(body, &mut fields)?;
    Ok(format!("{{{}}}", fields.join(",")))
}
fn prompt_title(prompt: &JsString) -> Option<JsString> {
    if let Ok(text) = String::from_utf16(prompt.units()) {
        return conversations::title_from_prompt(&text).map(Into::into);
    }
    let whitespace = |u: &u16| matches!(*u,9..=13|32|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff);
    let first = prompt
        .units()
        .split(|u| *u == 10)
        .map(|s| JsString::from_units(s.to_vec()).trim())
        .find(|s| !s.is_empty())?;
    let cleaned = first
        .units()
        .iter()
        .copied()
        .skip_while(|u| whitespace(u) || [45, 42, 35, 62].contains(u))
        .filter(|u| *u != 96)
        .collect::<Vec<_>>();
    let words = cleaned
        .split(whitespace)
        .filter(|s| !s.is_empty())
        .take(9)
        .collect::<Vec<_>>();
    let mut units = Vec::new();
    for (i, word) in words.iter().enumerate() {
        if i > 0 {
            units.push(32);
        }
        units.extend_from_slice(word);
    }
    let mut title = JsString::from_units(units);
    if title.len() > 64 {
        let mut end = 61;
        if (0xd800..=0xdbff).contains(&title.units()[end - 1])
            && (0xdc00..=0xdfff).contains(&title.units()[end])
        {
            end -= 1;
        }
        title = title.slice(0, end).trim_end();
        title.push_str("...");
    }
    let end = title
        .units()
        .iter()
        .rposition(|u| ![46, 44, 59, 58, 33, 63, 45].contains(u))
        .map_or(0, |n| n + 1);
    let title = title.slice(0, end).trim();
    (!title.is_empty()).then_some(title)
}
fn update_input(ctx: &Context, body: &Body) -> Result<String> {
    let mut raw = select(
        body,
        &[
            "title",
            "pinned",
            "archived",
            "modelId",
            "reasoningEffort",
            "permissionMode",
            "archiveReason",
            "archiveInactiveDays",
            "archiveOriginProjectless",
            "expectedUpdatedAt",
        ],
    );
    raw.pop();
    conversations::preference::update_fields(body, &mut raw)?;
    if let Some(read) = bool_field(body, "read") {
        if raw.len() > 1 {
            raw.push(',');
        }
        raw.push_str(&format!(
            "\"readAt\":{}",
            if read {
                serde_json::to_string(&ctx.now()?)?
            } else {
                "null".into()
            }
        ));
        if read {
            if let Some(activity) = body.field("readActivity") {
                raw.push_str(&format!(
                    ",\"readActivity\":{}",
                    select(&activity, &["id", "order"])
                ));
            }
        }
    }
    raw.push('}');
    Ok(raw)
}
fn context_input(body: &Body) -> Result<String> {
    let revision = body
        .field("expectedRevision")
        .and_then(|v| v.raw.get().parse::<f64>().ok())
        .expect("validated revision") as u64;
    let mutation = body.field("mutation").expect("validated mutation");
    let mut fields = Vec::new();
    for key in mutation.keys().expect("mutation object") {
        let key = String::from_utf16(key.units()).expect("known mutation key");
        if fields.iter().any(|(known, _)| known == &key) {
            continue;
        }
        let value = mutation.field(&key).expect("mutation field");
        let raw = if matches!(key.as_str(), "startOffset" | "endOffset") {
            (value.raw.get().parse::<f64>().expect("validated offset") as u64).to_string()
        } else {
            value.raw.get().to_owned()
        };
        fields.push((key, raw));
    }
    Ok(format!(
        "{{\"expectedRevision\":{revision},\"mutation\":{{{}}}}}",
        fields
            .into_iter()
            .map(|(key, raw)| format!(
                "{}:{raw}",
                serde_json::to_string(&key).expect("known field")
            ))
            .collect::<Vec<_>>()
            .join(",")
    ))
}
fn parse_messages(body: &Body, cid: &str) -> Result<Vec<messages::Message>> {
    let items = body
        .field("messages")
        .and_then(|v| v.array())
        .filter(|v| !v.is_empty() && v.len() <= 20)
        .ok_or_else(|| Error::new(400, "", "Invalid conversation messages request."))?;
    let mut rows = Vec::new();
    for item in items {
        if text(&item, "id").is_some_and(|id| messages::is_runtime_owned_id(&id)) {
            return Err(Error::new(
                400,
                "",
                "desktop-run message ids are reserved for Codevalanche runtime persistence",
            ));
        }
        let mut raw = select(
            &item,
            &[
                "id",
                "role",
                "title",
                "body",
                "createdAt",
                "modelId",
                "originConversationId",
                "runId",
                "hasRuntimeGeneratedNormalSuccessReceipt",
                "attachments",
            ],
        );
        raw.pop();
        for key in [
            "statusLabel",
            "steerSegments",
            "steerSegmentLead",
            "promptOrigin",
            "promptBodyKind",
            "status",
        ] {
            if annotation_valid(&item, key) {
                if let Some(value) = item.field(key) {
                    if raw.len() > 1 {
                        raw.push(',');
                    }
                    raw.push_str(&format!(
                        "{}:{}",
                        serde_json::to_string(key)?,
                        value.raw.get()
                    ));
                }
            }
        }
        if raw.len() > 1 {
            raw.push(',');
        }
        raw.push_str(&format!(
            "\"conversationId\":{}}}",
            serde_json::to_string(cid)?
        ));
        rows.push(serde_json::from_str(&raw)?);
    }
    Ok(rows)
}
fn with_list_revision(mut response: Response, revision: Option<String>) -> Result<Response> {
    if let Some(revision) = revision {
        response.headers.insert(CONVERSATION_LIST_REVISION.into(), revision);
    }
    Ok(response)
}

fn list(
    ctx: &Context,
    wid: &str,
    request: &Request<'_>,
    services: &dyn NativeServices,
) -> Result<Response> {
    let archived = match request.query.get("archived").map(String::as_str) {
        Some("1" | "true") => "only",
        Some("include") => "include",
        _ => "exclude",
    };
    let page = match page_request(request) {
        Ok(page) => page,
        Err(error) => return Response::json(400, &json!({"ok":false,"error":error.message})),
    };
    let snapshot = conversations::listing::load(ctx, wid, archived, page.is_some())?;
    let Some((limit, cursor)) = page else {
        let (raw, revision) = snapshot.full()?;
        return with_list_revision(envelope(200, "conversations", &raw)?, revision);
    };
    let enabled = services.conversation_history_paging_enabled(ctx)?;
    let (raw, next) = if enabled {
        snapshot.page(limit, cursor.as_ref())?
    } else {
        (snapshot.full()?.0, None)
    };
    Response::raw_json(200, format!(
        "{{\"ok\":true,\"conversations\":{raw},\"nextCursor\":{},\"totalCount\":{},\"paged\":{enabled}}}",
        serde_json::to_string(&next)?, snapshot.len(),
    ))
}
fn failure(route: RouteId, method: &str, error: Error) -> Result<Response> {
    let asset_route = matches!(
        route,
        RouteId::ChatAttachments | RouteId::GeneratedAttachments | RouteId::ProducedAttachments
    );
    // A project that no longer exists keeps its own status and code, so the
    // Studio can say so (never a bare 500 from the wording rules below).
    if error.code == "workspace_not_found" && route != RouteId::Handoff {
        return Ok(Response::from_error(error));
    }
    if matches!(error.status, 401 | 503) || (error.status == 403 && !asset_route) {
        let response = Response::from_error(error);
        return Ok(if route == RouteId::Handoff {
            response.no_store()
        } else {
            response
        });
    }
    let lower = error.message.to_lowercase();
    let mut status = if lower.contains("not found") || lower.contains("enoent") {
        404
    } else {
        500
    };
    if route == RouteId::Handoff {
        return Response::json(
            409,
            &json!({"ok":false,"error":projection::handoff_route_code(&error)}),
        )
        .map(Response::no_store);
    }
    if route == RouteId::ConversationById && method == "PATCH" && lower.contains("changed since") {
        status = 409;
    }
    if route == RouteId::ConversationById
        && method == "DELETE"
        && lower.contains("default conversation")
    {
        status = 400;
    }
    if route == RouteId::ActivityContext {
        if error.status == 409 {
            return Response::json(
                409,
                &json!({"ok":false,"error":"Activity context changed in another request.","currentRevision":error.details.as_ref().and_then(|d|d.get("currentRevision")).cloned().unwrap_or(Value::Null)}),
            );
        }
        if status == 404 {
            return Response::json(
                404,
                &json!({"ok":false,"error":"Activity context was not found."}),
            );
        }
        if [
            "invalid",
            "required",
            "must ",
            "at most",
            "already exists",
            "offset",
        ]
        .iter()
        .any(|s| lower.contains(s))
        {
            status = 400;
        } else {
            return Response::json(
                500,
                &json!({"ok":false,"error":if method=="GET"{"Failed to read Activity context."}else{"Failed to save Activity context."}}),
            );
        }
    }
    if route == RouteId::Goals {
        if error.code.starts_with("goal_control_") {
            return Response::json(
                if error.code == "goal_control_invalid" {
                    400
                } else {
                    409
                },
                &json!({"ok":false,"error":error.code}),
            );
        }
        if lower.contains("completion conflict") {
            status = 409;
        }
        if method == "GET" {
            return Response::json(
                status,
                &json!({"ok":false,"error":error.message,"goals":[],"activeGoal":null}),
            );
        }
    }
    let deleted_read = method == "GET"
        && matches!(route, RouteId::Conversation | RouteId::Report)
        && error.status == 410
        && error.code == "conversation_permanently_deleted";
    if asset_route
        || deleted_read
        || (route == RouteId::Conversations && error.code == "workspace_is_not_reserved_task_storage")
    {
        let mut value = json!({"ok":false});
        if !error.code.is_empty() {
            value["code"] = json!(error.code);
            status = error.status;
        }
        value["error"] = json!(error.message);
        return Response::json(status, &value);
    }
    if error.status == 400 {
        status = 400;
    }
    Response::json(status, &json!({"ok":false,"error":error.message}))
}
#[derive(Clone, Copy)]
enum Kind {
    Text(usize, usize, bool, bool),
    Bool,
    Number(f64, f64),
    Enum(&'static [&'static str]),
    Literal(bool),
    Date,
}
#[derive(Clone, Copy)]
struct Rule {
    key: &'static str,
    kind: Kind,
    optional: bool,
}
fn txt(key: &'static str, min: usize, max: usize, optional: bool) -> Rule {
    Rule {
        key,
        kind: Kind::Text(min, max, false, false),
        optional,
    }
}
fn boolean(key: &'static str, optional: bool) -> Rule {
    Rule {
        key,
        kind: Kind::Bool,
        optional,
    }
}
fn number(key: &'static str, min: f64, max: f64, optional: bool) -> Rule {
    Rule {
        key,
        kind: Kind::Number(min, max),
        optional,
    }
}
fn enumeration(key: &'static str, values: &'static [&'static str], optional: bool) -> Rule {
    Rule {
        key,
        kind: Kind::Enum(values),
        optional,
    }
}
fn nullable(mut rule: Rule) -> Rule {
    if let Kind::Text(min, max, _, trim) = rule.kind {
        rule.kind = Kind::Text(min, max, true, trim);
    }
    rule
}
fn trimmed(mut rule: Rule) -> Rule {
    if let Kind::Text(min, max, null, _) = rule.kind {
        rule.kind = Kind::Text(min, max, null, true);
    }
    rule
}
fn rule(body: &Body, r: Rule, issues: &mut Vec<Value>) {
    let field = body.field(r.key);
    if r.optional && field.is_none() {
        return;
    }
    match r.kind {
        Kind::Text(min, max, null, trim) => {
            if null && field.as_ref().is_some_and(|v| v.kind() == "null") {
                return;
            }
            let Some(mut value) = field.as_ref().and_then(Body::string) else {
                issues.push(crate::imports::http::type_issue(
                    "string",
                    field.as_ref(),
                    r.key,
                ));
                return;
            };
            if trim {
                value = value.trim();
            }
            if value.len() < min {
                issues.push(json!({"origin":"string","code":"too_small","minimum":min,"inclusive":true,"path":[r.key],"message":format!("Too small: expected string to have >={min} characters")}));
            }
            if value.len() > max {
                issues.push(json!({"origin":"string","code":"too_big","maximum":max,"inclusive":true,"path":[r.key],"message":format!("Too big: expected string to have <={max} characters")}));
            }
        }
        Kind::Bool => {
            if !field.as_ref().is_some_and(|v| v.kind() == "boolean") {
                issues.push(crate::imports::http::type_issue(
                    "boolean",
                    field.as_ref(),
                    r.key,
                ));
            }
        }
        Kind::Number(min, max) => {
            let n = field
                .as_ref()
                .filter(|v| v.kind() == "number")
                .and_then(|v| v.raw.get().parse::<f64>().ok());
            let Some(n) = n.filter(|n| n.is_finite()) else {
                issues.push(crate::imports::http::type_issue(
                    "number",
                    field.as_ref(),
                    r.key,
                ));
                return;
            };
            if n.fract() != 0. {
                issues.push(json!({"expected":"int","format":"safeint","code":"invalid_type","path":[r.key],"message":"Invalid input: expected int, received number"}));
                return;
            }
            if n < min {
                issues.push(json!({"origin":"number","code":"too_small","minimum":min as u64,"inclusive":true,"path":[r.key],"message":format!("Too small: expected number to be >={min}")}));
            }
            if n > max {
                issues.push(json!({"origin":"number","code":"too_big","maximum":max as u64,"inclusive":true,"path":[r.key],"message":format!("Too big: expected number to be <={max}")}));
            }
        }
        Kind::Enum(values) => {
            if !field
                .as_ref()
                .and_then(Body::string)
                .is_some_and(|s| values.iter().any(|v| s == *v))
            {
                issues.push(json!({"code":"invalid_value","values":values,"path":[r.key],"message":format!("Invalid option: expected one of {}",values.iter().map(|v|format!("\"{v}\"")).collect::<Vec<_>>().join("|"))}));
            }
        }
        Kind::Literal(value) => {
            if field.as_ref().map(|v| v.raw.get()) != Some(if value { "true" } else { "false" }) {
                issues.push(json!({"code":"invalid_value","values":[value],"path":[r.key],"message":format!("Invalid input: expected {value}")}));
            }
        }
        Kind::Date => {
            if field.as_ref().and_then(Body::string).is_none() {
                issues.push(crate::imports::http::type_issue(
                    "string",
                    field.as_ref(),
                    r.key,
                ));
            } else if !text(body, r.key).is_some_and(|s| {
                static DATE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
                DATE.get_or_init(|| {
                    regex::Regex::new(&DATETIME_PATTERN[1..DATETIME_PATTERN.len() - 1])
                        .expect("schema datetime pattern")
                })
                .is_match(&s)
                    && chrono::DateTime::parse_from_rfc3339(&s).is_ok()
            }) {
                issues.push(json!({"origin":"string","code":"invalid_format","format":"datetime","pattern":DATETIME_PATTERN,"path":[r.key],"message":"Invalid ISO datetime"}));
            }
        }
    }
}
const DATETIME_PATTERN: &str = r"/^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z))$/";
fn rules(body: &Body, fields: &[Rule], issues: &mut Vec<Value>) {
    for r in fields {
        rule(body, *r, issues);
    }
}
fn prefix(issues: &mut [Value], path: &[Value]) {
    for issue in issues {
        let mut full = path.to_vec();
        if let Some(tail) = issue["path"].as_array() {
            full.extend(tail.clone());
        }
        issue["path"] = json!(full);
    }
}
fn strict(body: &Body, fields: &[&str], issues: &mut Vec<Value>) {
    if let Some(keys) = body.keys() {
        let unknown = keys
            .into_iter()
            .filter(|k| !fields.iter().any(|f| k == *f))
            .map(|k| k.to_utf8_lossy())
            .collect::<Vec<_>>();
        if !unknown.is_empty() {
            issues.push(json!({"code":"unrecognized_keys","keys":unknown,"path":[],"message":format!("Unrecognized key{}: {}",if unknown.len()>1{"s"}else{""},unknown.iter().map(|k|serde_json::to_string(k).expect("key")).collect::<Vec<_>>().join(", "))}));
        }
    }
}
fn union_issue(discriminator: &str, options: &[&str]) -> Value {
    json!({"code":"invalid_union","errors":[],"note":"No matching discriminator","discriminator":discriminator,"options":options,"path":[discriminator],"message":format!("Invalid discriminator value. Expected {}",options.iter().map(|v|format!("'{v}'")).collect::<Vec<_>>().join(" | "))})
}
fn bounded(issues: Vec<Value>, activity: bool) -> Vec<Value> {
    issues
        .into_iter()
        .take(20)
        .map(|issue| {
            let mut code = issue["code"].as_str().unwrap_or("custom").to_string();
            let values = issue["values"].as_array();
            let mut message = issue["message"]
                .as_str()
                .unwrap_or("Invalid input")
                .to_string();
            if code == "invalid_value" {
                if values.is_some_and(|v| v.len() == 1) {
                    code = "invalid_literal".into();
                    message = "Invalid literal value.".into();
                } else {
                    code = "invalid_enum_value".into();
                    message = format!(
                        "Invalid enum value. Expected {}.",
                        values
                            .map(|v| v
                                .iter()
                                .map(|v| format!("'{}'", v.as_str().unwrap_or("")))
                                .collect::<Vec<_>>()
                                .join(" | "))
                            .unwrap_or_default()
                    );
                }
            }
            let units = message.encode_utf16().collect::<Vec<_>>();
            if units.len() > 200 {
                message = String::from_utf16_lossy(&units[..200]);
                if !activity {
                    message.push('…');
                }
            }
            json!({"code":code,"path":issue["path"],"message":message})
        })
        .collect()
}
fn invalid(error: &str, issues: Vec<Value>, bound: bool, activity: bool) -> Result<Response> {
    Response::json(
        400,
        &json!({"ok":false,"error":error,"issues":if bound{bounded(issues,activity)}else{issues}}),
    )
}
fn validate_request(
    route: RouteId,
    request: &Request<'_>,
    parsed: Option<&Body>,
    body: &Body,
) -> Result<Option<Response>> {
    if matches!(route, RouteId::Conversation | RouteId::Search) && request.method == "GET" {
        return validate_query(route, request);
    }
    let (error, bound, activity) = match (route, request.method) {
        (RouteId::Conversations, "POST") => ("Invalid conversation request.", true, false),
        (RouteId::ConversationById, "PATCH") => ("Invalid conversation update.", true, false),
        (RouteId::Messages, "POST") => ("Invalid conversation messages request.", false, false),
        (RouteId::Messages, "DELETE") => (
            "Invalid conversation messages delete request.",
            false,
            false,
        ),
        (RouteId::Fork, "POST") => ("Invalid conversation fork request.", false, false),
        (RouteId::Goals, "POST") => ("Invalid goal action request.", false, false),
        (RouteId::ActivityContext, "PATCH") => ("Invalid Activity context request.", true, true),
        (RouteId::ChatAttachments, "POST") => {
            ("Invalid chat attachment upload request", false, false)
        }
        _ => return Ok(None),
    };
    if parsed.is_none()
        && matches!(
            route,
            RouteId::Conversations
                | RouteId::ConversationById
                | RouteId::ActivityContext
                | RouteId::ChatAttachments
        )
    {
        return Ok(Some(malformed(error)?));
    }
    let mut issues = crate::imports::http::object_issues(body);
    if issues.is_empty() {
        match route {
            RouteId::Conversations => rules(
                body,
                &[
                    txt("title", 1, 120, true),
                    boolean("titleIsPlaceholder", true),
                    txt("initialPrompt", 0, usize::MAX, true),
                    txt("idempotencyKey", 1, 200, true),
                    boolean("projectlessTask", true),
                    boolean("sideChat", true),
                    boolean("coordinator", true),
                ],
                &mut issues,
            ),
            RouteId::ConversationById => {
                rules(
                    body,
                    &[
                        txt("title", 1, 120, true),
                        boolean("pinned", true),
                        boolean("archived", true),
                        nullable(txt("modelId", 1, 160, true)),
                        nullable(txt("reasoningEffort", 1, 64, true)),
                        nullable(txt("permissionMode", 1, 256, true)),
                        boolean("read", true),
                    ],
                    &mut issues,
                );
                if let Some(a) = body.field("readActivity") {
                    let mut nested = crate::imports::http::object_issues(&a);
                    if nested.is_empty() {
                        rules(
                            &a,
                            &[
                                nullable(txt("id", 1, 96, false)),
                                nullable(txt("order", 1, 160, false)),
                            ],
                            &mut nested,
                        );
                    }
                    prefix(&mut nested, &[json!("readActivity")]);
                    issues.extend(nested);
                }
                rules(
                    body,
                    &[
                        enumeration("archiveReason", &["manual", "auto_inactive"], true),
                        number("archiveInactiveDays", 1., 3650., true),
                        boolean("archiveOriginProjectless", true),
                        Rule {
                            key: "expectedUpdatedAt",
                            kind: Kind::Date,
                            optional: true,
                        },
                    ],
                    &mut issues,
                );
            }
            RouteId::Fork => rules(
                body,
                &[
                    txt("title", 1, 120, true),
                    txt("sourceMessageId", 1, 160, true),
                    boolean("sideChat", true),
                ],
                &mut issues,
            ),
            RouteId::Messages if request.method == "DELETE" => {
                rule(body, txt("runId", 1, 160, false), &mut issues)
            }
            RouteId::Messages => validate_messages(body, &mut issues),
            RouteId::Goals => validate_goal(body, &mut issues),
            RouteId::ActivityContext => validate_context(body, &mut issues),
            RouteId::ChatAttachments => {
                rules(
                    body,
                    &[
                        txt("batchId", 1, 96, false),
                        txt("fileName", 1, 1024, false),
                        txt("mimeType", 1, 160, false),
                        txt("contentBase64", 1, usize::MAX, false),
                    ],
                    &mut issues,
                );
                if let Some(ids) = body.field("removedAttachmentIds") {
                    array_items(
                        &ids,
                        "removedAttachmentIds",
                        0,
                        64,
                        Some((1, 96)),
                        &mut issues,
                    );
                }
            }
            _ => (),
        }
        if let Some(refused) = conversations::preference::refusal(route, body, &mut issues)? {
            return Ok(Some(refused));
        }
    }
    if issues.is_empty() {
        Ok(None)
    } else {
        Ok(Some(invalid(error, issues, bound, activity)?))
    }
}
fn array_items(
    body: &Body,
    key: &str,
    min: usize,
    max: usize,
    text: Option<(usize, usize)>,
    issues: &mut Vec<Value>,
) -> Option<Vec<Body>> {
    let Some(items) = body.array() else {
        issues.push(crate::imports::http::type_issue("array", Some(body), key));
        return None;
    };
    if items.len() < min {
        issues.push(json!({"origin":"array","code":"too_small","minimum":min,"inclusive":true,"path":[key],"message":format!("Too small: expected array to have >={min} items")}));
    }
    if items.len() > max {
        issues.push(json!({"origin":"array","code":"too_big","maximum":max,"inclusive":true,"path":[key],"message":format!("Too big: expected array to have <={max} items")}));
    }
    if let Some((min, max)) = text {
        for (i, item) in items.iter().enumerate() {
            let wrapped = Body::parse(format!("{{\"item\":{}}}", item.raw.get()).as_bytes())
                .expect("raw item");
            let mut nested = Vec::new();
            rule(&wrapped, txt("item", min, max, false), &mut nested);
            for issue in &mut nested {
                issue["path"] = json!([key, i]);
            }
            issues.extend(nested);
        }
    }
    Some(items)
}
fn validate_messages(body: &Body, issues: &mut Vec<Value>) {
    let Some(array) = body.field("messages") else {
        issues.push(crate::imports::http::type_issue("array", None, "messages"));
        return;
    };
    let Some(items) = array_items(&array, "messages", 1, 20, None, issues) else {
        return;
    };
    for (i, item) in items.iter().enumerate() {
        let mut nested = crate::imports::http::object_issues(item);
        if nested.is_empty() {
            rule(item, txt("id", 1, 160, false), &mut nested);
            if text(item, "id").is_some_and(|s| messages::is_runtime_owned_id(&s)) {
                nested.push(json!({"code":"custom","path":["id"],"message":"desktop-run message ids are reserved for Codevalanche runtime persistence"}));
            }
            rules(
                item,
                &[
                    enumeration("role", &["user", "assistant"], false),
                    txt("title", 1, 160, false),
                    txt("body", 1, usize::MAX, false),
                    Rule {
                        key: "createdAt",
                        kind: Kind::Date,
                        optional: false,
                    },
                    txt("modelId", 0, 160, true),
                    nullable(txt("originConversationId", 1, 160, true)),
                    nullable(txt("runId", 1, 160, true)),
                    boolean("hasRuntimeGeneratedNormalSuccessReceipt", true),
                ],
                &mut nested,
            );
            if let Some(attachments) = item.field("attachments") {
                validate_attachments(&attachments, &mut nested);
            }
        }
        prefix(&mut nested, &[json!("messages"), json!(i)]);
        issues.extend(nested);
    }
}
fn validate_attachments(body: &Body, issues: &mut Vec<Value>) {
    if let Some(items) = array_items(body, "attachments", 0, 12, None, issues) {
        for (i, item) in items.iter().enumerate() {
            let mut nested = crate::imports::http::object_issues(item);
            if nested.is_empty() {
                rules(
                    item,
                    &[
                        txt("id", 1, 160, false),
                        txt("batchId", 1, 96, true),
                        txt("fileName", 1, 240, false),
                        txt("mimeType", 1, 160, false),
                        number("sizeBytes", 0., 9_007_199_254_740_991., false),
                        enumeration("kind", &["image", "document"], false),
                        enumeration("origin", &["user", "agent"], true),
                        txt("sourcePath", 1, 1024, true),
                    ],
                    &mut nested,
                );
                if let Some(id) = item.field("generatedImageId") {
                    if id.kind() != "string" {
                        nested.push(crate::imports::http::type_issue(
                            "string",
                            Some(&id),
                            "generatedImageId",
                        ));
                    } else if !id.string().is_some_and(|s| {
                        s.len() == 64 && s.units().iter().all(|u| matches!(u,48..=57|97..=102))
                    }) {
                        nested.push(json!({"origin":"string","code":"invalid_format","format":"regex","pattern":"/^[a-f0-9]{64}$/u","path":["generatedImageId"],"message":"Invalid string: must match pattern /^[a-f0-9]{64}$/u"}));
                    }
                }
            }
            prefix(&mut nested, &[json!("attachments"), json!(i)]);
            issues.extend(nested);
        }
    }
}
fn annotation_valid(body: &Body, key: &'static str) -> bool {
    let Some(value) = body.field(key) else {
        return false;
    };
    let mut issues = Vec::new();
    match key {
        "statusLabel" => rule(body, txt("statusLabel", 1, 120, true), &mut issues),
        "steerSegmentLead" => rule(
            body,
            txt("steerSegmentLead", 0, usize::MAX, true),
            &mut issues,
        ),
        "promptOrigin" => rule(
            body,
            enumeration("promptOrigin", &["harness_turn"], true),
            &mut issues,
        ),
        "promptBodyKind" => rule(
            body,
            enumeration("promptBodyKind", &["harness_turn_fallback"], true),
            &mut issues,
        ),
        "status" => rule(
            body,
            enumeration("status", &["done", "error"], true),
            &mut issues,
        ),
        "steerSegments" => {
            let Some(marks) = value.array().filter(|v| v.len() <= 200) else {
                return false;
            };
            for mark in marks {
                issues.extend(crate::imports::http::object_issues(&mark));
                if !issues.is_empty() {
                    return false;
                }
                rules(
                    &mark,
                    &[
                        txt("steerMessageId", 1, 400, false),
                        number("at", 0., 9_007_199_254_740_991., false),
                    ],
                    &mut issues,
                );
                strict(&mark, &["steerMessageId", "at"], &mut issues);
            }
        }
        _ => return false,
    };
    issues.is_empty()
}
fn validate_goal(body: &Body, issues: &mut Vec<Value>) {
    let action = text(body, "action").unwrap_or_default();
    match action.as_str() {
        "set_goal" => rule(body, txt("objective", 1, 4000, false), issues),
        "attach_run" => rules(
            body,
            &[txt("goalId", 1, 120, true), txt("runId", 1, 160, false)],
            issues,
        ),
        "refresh_evidence" => rule(body, txt("runId", 1, 160, true), issues),
        "complete_goal" => rules(
            body,
            &[
                txt("goalId", 1, 120, false),
                Rule {
                    key: "expectedUpdatedAt",
                    kind: Kind::Date,
                    optional: false,
                },
                Rule {
                    key: "objectiveAchieved",
                    kind: Kind::Literal(true),
                    optional: false,
                },
                Rule {
                    key: "noRequiredWorkRemaining",
                    kind: Kind::Literal(true),
                    optional: false,
                },
                Rule {
                    key: "evidenceReviewed",
                    kind: Kind::Literal(true),
                    optional: false,
                },
                txt("summary", 1, 1000, false),
            ],
            issues,
        ),
        "pause_goal" | "resume_goal" | "stop_goal" => rules(
            body,
            &[
                txt("goalId", 1, 120, false),
                number("expectedControlRevision", 0., 9_007_199_254_740_991., false),
                txt("intentId", 1, 120, false),
                txt("reason", 0, 1000, true),
                txt("runId", 1, 160, true),
            ],
            issues,
        ),
        _ => issues.push(union_issue(
            "action",
            &[
                "set_goal",
                "attach_run",
                "refresh_evidence",
                "complete_goal",
                "pause_goal",
                "resume_goal",
                "stop_goal",
            ],
        )),
    }
}
fn validate_context(body: &Body, issues: &mut Vec<Value>) {
    rule(
        body,
        number("expectedRevision", 0., 9_007_199_254_740_991., false),
        issues,
    );
    let Some(mutation) = body.field("mutation") else {
        issues.push(crate::imports::http::type_issue("object", None, "mutation"));
        strict(body, &["expectedRevision", "mutation"], issues);
        return;
    };
    let mut nested = crate::imports::http::object_issues(&mutation);
    if nested.is_empty() {
        let kind = text(&mutation, "kind").unwrap_or_default();
        let fields: &[Rule] = match kind.as_str() {
            "set_project_instructions" | "set_notes" => &[txt("text", 0, 12000, false)],
            "refresh_recap" => &[],
            "pin_message" => &[trimmed(txt("messageId", 1, 160, false))],
            "update_pin" => &[
                trimmed(txt("pinId", 1, 200, false)),
                trimmed(txt("label", 1, 300, true)),
                boolean("done", true),
            ],
            "unpin_message" => &[trimmed(txt("pinId", 1, 200, false))],
            "create_marker" => &[
                trimmed(txt("markerId", 1, 200, true)),
                trimmed(txt("messageId", 1, 160, false)),
                number("startOffset", 0., 9_007_199_254_740_991., false),
                number("endOffset", 1., 9_007_199_254_740_991., false),
                enumeration("style", &["highlight", "underline"], false),
                enumeration(
                    "color",
                    &["yellow", "green", "blue", "purple", "red"],
                    false,
                ),
            ],
            "update_marker" => &[
                trimmed(txt("markerId", 1, 200, false)),
                trimmed(txt("label", 1, 300, true)),
                boolean("done", true),
            ],
            "delete_marker" => &[trimmed(txt("markerId", 1, 200, false))],
            _ => {
                nested.push(union_issue(
                    "kind",
                    &[
                        "set_project_instructions",
                        "set_notes",
                        "refresh_recap",
                        "pin_message",
                        "update_pin",
                        "unpin_message",
                        "create_marker",
                        "update_marker",
                        "delete_marker",
                    ],
                ));
                &[]
            }
        };
        if nested.is_empty() {
            rules(&mutation, fields, &mut nested);
            let mut allowed = vec!["kind"];
            allowed.extend(fields.iter().map(|r| r.key));
            strict(&mutation, &allowed, &mut nested);
        }
    }
    prefix(&mut nested, &[json!("mutation")]);
    issues.extend(nested);
    strict(body, &["expectedRevision", "mutation"], issues);
}
fn validate_query(route: RouteId, request: &Request<'_>) -> Result<Option<Response>> {
    if route == RouteId::Conversation {
        if [
            ("conversationId", 512),
            ("slice", 16),
            ("limit", 32),
            ("before", 32),
            ("beforeEntryId", 512),
            ("beforeCreatedAt", 128),
            ("ifRevision", 512),
        ]
        .iter()
        .any(|(k, max)| {
            request
                .query
                .get(*k)
                .is_some_and(|s| s.chars().count() > *max)
        }) {
            return Ok(Some(Response::json(
                400,
                &json!({"ok":false,"error":"Invalid conversation query."}),
            )?));
        }
        return Ok(None);
    }
    let raw = serde_json::to_vec(request.query)?;
    let body = Body::parse(&raw).expect("query object");
    let mut issues = Vec::new();
    rule(&body, txt("q", 1, 200, false), &mut issues);
    if let Some(limit) = request.query.get("limit") {
        let n = js_number(limit);
        if !n.is_finite() {
            issues.push(json!({"code":"invalid_type","path":["limit"],"message":format!("Invalid input: expected number, received {}",if n.is_nan(){"NaN"}else if n.is_sign_negative(){"-Infinity"}else{"Infinity"})}));
        } else if n.fract() != 0. {
            issues.push(json!({"code":"invalid_type","path":["limit"],"message":"Invalid input: expected int, received number"}));
        } else if n < 1. {
            issues.push(json!({"code":"too_small","path":["limit"],"message":"Too small: expected number to be >=1"}));
        } else if n > 200. {
            issues.push(json!({"code":"too_big","path":["limit"],"message":"Too big: expected number to be <=200"}));
        }
    }
    rule(&body, txt("cursor", 1, 512, true), &mut issues);
    if issues.is_empty() {
        Ok(None)
    } else {
        Ok(Some(invalid(
            "Invalid conversation search request.",
            issues,
            true,
            false,
        )?))
    }
}
fn js_number(raw: &str) -> f64 {
    let value = JsString::from(raw).trim();
    let text = String::from_utf16(value.units()).expect("query strings are Unicode scalar strings");
    let raw = text.as_str();
    if raw.is_empty() {
        return 0.;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = raw.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut n = 0.;
            for digit in digits.chars() {
                let Some(value) = digit.to_digit(radix).filter(|_| digit.is_ascii()) else {
                    return f64::NAN;
                };
                n = n * radix as f64 + value as f64;
            }
            return n;
        }
    }
    if matches!(raw, "Infinity" | "+Infinity" | "-Infinity") {
        return raw.parse().unwrap_or(f64::NAN);
    }
    static DECIMAL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    if !DECIMAL
        .get_or_init(|| {
            regex::Regex::new(r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$")
                .expect("JS number syntax")
        })
        .is_match(raw)
    {
        return f64::NAN;
    }
    raw.parse().unwrap_or(f64::NAN)
}
fn page_request(request: &Request<'_>) -> Result<Option<(usize, Option<Value>)>> {
    if !request.query.contains_key("limit") && !request.query.contains_key("cursor") {
        return Ok(None);
    }
    let limit = if let Some(value) = request.query.get("limit") {
        if value.is_empty() || value.len() > 7 || !value.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Error::new(400, "", "Invalid conversation page limit."));
        }
        value.parse::<usize>().ok().filter(|n| (1..=1000).contains(n))
            .ok_or_else(|| Error::new(400, "", "Invalid conversation page limit."))?
    } else {
        200
    };
    let cursor = if let Some(value) = request.query.get("cursor") {
        if value.is_empty() || value.len() > 512 {
            return Err(Error::new(400, "", "Invalid conversation page cursor."));
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(value)
            .map_err(|_| Error::new(400, "", "Invalid conversation page cursor."))?;
        let cursor: Value = serde_json::from_slice(&bytes)
            .map_err(|_| Error::new(400, "", "Invalid conversation page cursor."))?;
        if cursor["v"] != 1
            || !matches!(cursor["p"].as_u64(), Some(0 | 1))
            || cursor["u"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > 64)
            || cursor["i"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > 96)
        {
            return Err(Error::new(400, "", "Invalid conversation page cursor."));
        }
        Some(cursor)
    } else {
        None
    };
    Ok(Some((limit, cursor)))
}

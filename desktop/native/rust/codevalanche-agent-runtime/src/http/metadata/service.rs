//! Native response for the phone attachment endpoint. Ingress admits the
//! session/action first and supplies its live lease to this resource check.
use super::attachments::{self, NativeAttachmentIntegrity};
use super::route_input::{self, parse_strings, StringField};
use crate::{
    http::{AgentRequest, RequestLease},
    workspace::BodyState,
    AgentContext,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::atomic::Ordering};

/// The wire sentence of `attachment_not_found`, shared with the restored-attachment check.
pub(super) const ATTACHMENT_NOT_FOUND: &str = "Chat attachment was not found.";

pub struct MetadataResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}
impl MetadataResponse {
    pub(super) fn plain_json(status: u16, value: Value) -> Self {
        Self {
            status,
            headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
            body: serde_json::to_vec(&value).expect("JSON value serialization"),
        }
    }
    pub(super) fn command_json(status: u16, value: Value) -> Self {
        let mut response = Self::plain_json(status, value);
        if status == 200 {
            response
                .headers
                .insert("cache-control".into(), "no-store".into());
        }
        response
    }
    pub(super) fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            headers: BTreeMap::from([
                ("content-type".into(), "application/json".into()),
                ("cache-control".into(), "no-store, max-age=0".into()),
            ]),
            body: serde_json::to_vec(&value).expect("JSON value serialization"),
        }
    }
}
fn cancelled(request: &AgentRequest, lease: &dyn RequestLease) -> bool {
    request.cancelled.load(Ordering::SeqCst) || lease.assert_current().is_err()
}
fn route_input_refusal(error: &str, issues: Vec<Value>) -> MetadataResponse {
    MetadataResponse::json(400, route_input::refusal(error, issues))
}
/// The route's catch: a typed store refusal keeps its code and message with
/// the incumbent's status per code; anything else is the generic 500.
fn attachment_error(error: attachments::AttachmentError, upload: bool) -> MetadataResponse {
    if error.status >= 500 {
        let message = if upload {
            error.message
        } else {
            "attachment_read_failed".into()
        };
        return MetadataResponse::json(500, json!({"ok":false,"error":message}));
    }
    let status = match error.code {
        "attachment_not_found" => 404,
        "attachment_already_consumed" if upload => 409,
        _ => 400,
    };
    MetadataResponse::json(
        status,
        json!({"ok":false,"code":error.code,"error":error.message}),
    )
}

pub fn handle_attachment(
    ctx: &AgentContext,
    request: &AgentRequest,
    lease: &dyn RequestLease,
) -> MetadataResponse {
    if cancelled(request, lease) {
        return MetadataResponse::json(
            403,
            json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}),
        );
    }
    if request.method == "GET" {
        let mut query = serde_json::Map::new();
        for key in ["workspaceId", "attachmentId"] {
            if let Some(value) = request.query.get(key) {
                query.insert(key.into(), json!(value));
            }
        }
        let field = |key| StringField {
            trim: true,
            max: Some(512),
            ..StringField::required(key).optional()
        };
        let required = "workspaceId and attachmentId are required";
        let parsed = match parse_strings(
            &Value::Object(query),
            &[field("workspaceId"), field("attachmentId")],
            false,
        ) {
            Ok(parsed) => parsed,
            Err(issues) => return route_input_refusal(required, issues),
        };
        let wid = parsed[0].as_deref().unwrap_or("");
        let aid = parsed[1].as_deref().unwrap_or("");
        if wid.is_empty() && aid.is_empty() {
            return MetadataResponse::json(
                200,
                json!({"ok":true,"limits":{"maxBytes":10*1024*1024,"maxCount":12}}),
            );
        }
        if wid.is_empty() || aid.is_empty() {
            return MetadataResponse::json(400, json!({"ok":false,"error":required}));
        }
        let manifest = match codevalanche_projects::registry::get(&ctx.projects, wid) {
            Ok(v) => v,
            // FN1's `registry::get` answers an id with no registration as
            // 409 folder_unavailable; the incumbent store answers 404, which
            // this route turns into `attachment_not_found`.
            Err(e)
                if e.status == 404
                    || codevalanche_projects::registry::list(&ctx.projects)
                        .is_ok_and(|rows| !rows.iter().any(|row| row["id"] == wid)) =>
            {
                return MetadataResponse::json(
                    404,
                    json!({"ok":false,"code":"attachment_not_found","error":ATTACHMENT_NOT_FOUND}),
                )
            }
            Err(_) => {
                return MetadataResponse::json(
                    500,
                    json!({"ok":false,"error":"attachment_read_failed"}),
                )
            }
        };
        if ctx
            .projects
            .authorize_workspace(&manifest, "agent.run")
            .is_err()
        {
            return MetadataResponse::json(
                403,
                json!({"ok":false,"error":"workspace_root_not_authorized"}),
            );
        }
        let root = match codevalanche_projects::registry::metadata_root(&ctx.projects, &manifest) {
            Ok(v) => v,
            Err(_) => {
                return MetadataResponse::json(
                    500,
                    json!({"ok":false,"error":"attachment_read_failed"}),
                )
            }
        };
        if cancelled(request, lease) {
            return MetadataResponse::json(
                403,
                json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}),
            );
        }
        return match attachments::read_asset(
            &ctx.projects,
            &root,
            wid,
            aid,
            &NativeAttachmentIntegrity,
        ) {
            Ok((row, bytes)) => {
                if cancelled(request, lease) {
                    return MetadataResponse::json(
                        403,
                        json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}),
                    );
                }
                let current = codevalanche_projects::registry::get(&ctx.projects, wid).ok();
                if !current.as_ref().is_some_and(|m| {
                    ctx.projects.authorize_workspace(m, "agent.run").is_ok()
                        && codevalanche_projects::registry::metadata_root(&ctx.projects, m)
                            .ok()
                            .is_some_and(|p| p == root)
                }) {
                    return MetadataResponse::json(
                        403,
                        json!({"ok":false,"error":"workspace_root_not_authorized"}),
                    );
                }
                let destination = request
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("sec-fetch-dest"))
                    .map(|(_, v)| v.as_str());
                let headers = attachments::asset_headers(
                    row["fileName"].as_str().unwrap_or(""),
                    row["mimeType"].as_str().unwrap_or(""),
                    bytes.len(),
                    destination,
                );
                MetadataResponse {
                    status: 200,
                    headers,
                    body: bytes,
                }
            }
            Err(e) => attachment_error(e, false),
        };
    }
    if request.method != "POST" {
        return MetadataResponse::json(405, json!({"ok":false,"error":"method_not_allowed"}));
    }
    // `readCodevalancheRouteJsonObjectBody(req, { allowEmpty: true })`: these
    // two refusals carry no cache header in the incumbent.
    let body = match &request.body {
        BodyState::Absent => json!({}),
        BodyState::Malformed => {
            return MetadataResponse::plain_json(
                400,
                json!({"ok":false,"error":"Invalid request body","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}),
            )
        }
        BodyState::Json(v) if v.is_object() => v.clone(),
        BodyState::Json(_) => {
            return MetadataResponse::plain_json(
                400,
                json!({"ok":false,"error":"Invalid request body"}),
            )
        }
    };
    let parsed = match parse_strings(
        &body,
        &[
            StringField::trimmed("workspaceRoot", 4096),
            StringField::trimmed("batchId", 512),
            StringField::trimmed("fileName", 1024),
            StringField::trimmed("mimeType", 256),
            StringField {
                min: Some(1),
                ..StringField::required("contentBase64")
            },
            StringField::trimmed("workspaceId", 512).nullish().optional(),
        ],
        false,
    ) {
        Ok(parsed) => parsed,
        Err(issues) => return route_input_refusal("missing_attachment_fields", issues),
    };
    let field = |index: usize| parsed[index].as_deref().unwrap_or("");
    let (root, batch, name, mime, content) = (field(0), field(1), field(2), field(3), field(4));
    // The project the attachment is for (ui-1141): on a folder several projects
    // share it lands in THAT project's store, where its run reads it. An id the
    // registry does not know keeps the root-only answer.
    let named = parsed[5].as_deref().filter(|id| {
        codevalanche_projects::registry::get(&ctx.projects, id).is_ok_and(|m| m["id"] == *id)
    });
    // `resolveCodevalancheDesktopAuthorizedWorkspaceRoot`: every refusal is 403.
    let resolved = match super::dispatcher::resolve_workspace_named(ctx, root, "agent.run", lease, named) {
        Ok(resolved) => resolved,
        Err(error) => return MetadataResponse::json(403, json!({"ok":false,"error":error})),
    };
    let manifest = resolved.manifest;
    let requested = resolved.canonical;
    let metadata = match codevalanche_projects::registry::metadata_root(&ctx.projects, &manifest) {
        Ok(v) => v,
        Err(_) => {
            return MetadataResponse::json(
                500,
                json!({"ok":false,"error":"attachment_write_failed"}),
            )
        }
    };
    let id = manifest["id"].as_str().unwrap_or("");
    let current = codevalanche_projects::registry::get(&ctx.projects, id).ok();
    let current_matches = current.as_ref().is_some_and(|m| {
        ctx.projects.authorize_workspace(m, "agent.run").is_ok()
            && ctx
                .projects
                .root(m)
                .ok()
                .and_then(|p| std::fs::canonicalize(p).ok())
                .is_some_and(|p| p == requested)
            && codevalanche_projects::registry::metadata_root(&ctx.projects, m)
                .ok()
                .is_some_and(|p| p == metadata)
    });
    if !current_matches {
        return MetadataResponse::json(
            403,
            json!({"ok":false,"error":"workspace_root_not_authorized"}),
        );
    }
    if cancelled(request, lease) {
        return MetadataResponse::json(
            403,
            json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}),
        );
    }
    match attachments::upload(
        &ctx.projects,
        &metadata,
        id,
        batch,
        name,
        mime,
        content,
        &NativeAttachmentIntegrity,
    ) {
        Ok(row) => MetadataResponse::json(201, json!({"ok":true,"attachment":row})),
        Err(e) => attachment_error(e, true),
    }
}

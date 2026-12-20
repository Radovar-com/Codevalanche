//! Single native dispatch boundary; no endpoint calls a Node route.
use crate::{
    archive,
    http::{Request, Response},
    imports,
    routes::{self, RouteId},
    services::NativeServices,
    Context, Error, Result,
};
use std::sync::atomic::AtomicBool;
pub fn handle(
    ctx: &Context,
    request: &Request<'_>,
    services: &dyn NativeServices,
    cancelled: &AtomicBool,
) -> Result<Response> {
    let matched = routes::resolve(request.path).ok_or_else(|| Error::new(404, "", "Not found."))?;
    let head = request.method == "HEAD";
    let operation = (|| -> Result<Response> {
        if !matched.allows(request.method) {
            return Ok(Response::empty(405));
        }
        if request.method == "OPTIONS" {
            let mut response = Response::empty(204);
            response
                .headers
                .insert("allow".into(), matched.allowed_methods().join(", "));
            return Ok(response);
        }
        if request.body.len() > matched.body_limit(request.method) {
            return Response::json(
                413,
                &serde_json::json!({"ok":false,"error":"Request body is too large."}),
            );
        }
        let path = if let Some(rest) = request.path.strip_prefix("/api/creator-desktop/") {
            format!("/api/codevalanche-desktop/{rest}")
        } else if let Some(rest) = request.path.strip_prefix("/api/creator/") {
            format!("/api/codevalanche/{rest}")
        } else {
            request.path.to_owned()
        };
        let request = Request {
            method: if head { "GET" } else { request.method },
            path: &path,
            query: request.query,
            headers: request.headers,
            body: request.body,
        };
        match matched.definition.id {
            RouteId::ArchiveDelete | RouteId::ArchiveSweep | RouteId::ArchiveWorkspaces => {
                services.authorize(
                    ctx,
                    if request.method == "GET" {
                        "desktop.settings_read"
                    } else {
                        "desktop.settings_write"
                    },
                )?;
                archive::http::handle(ctx, &request, &services.archive_services())
            }
            RouteId::ImportAutosync
            | RouteId::ImportChatgptExport
            | RouteId::ImportConversation
            | RouteId::ImportSync
            | RouteId::ImportRun
            | RouteId::ImportSources
            | RouteId::ImportStatus => {
                services.authorize(
                    ctx,
                    if request.method == "GET" {
                        "desktop.settings_read"
                    } else {
                        "desktop.settings_write"
                    },
                )?;
                imports::http::handle(ctx, &services.import_service(ctx)?, &request)
            }
            RouteId::VoiceActivity
            | RouteId::VoiceDialogue
            | RouteId::VoiceEngine
            | RouteId::VoiceSynthesis
            | RouteId::VoiceTranscribe => services.voice(ctx, &request, cancelled),
            _ => crate::conversation_http::handle(ctx, &request, services),
        }
    })();
    if head {
        let mut response = operation.unwrap_or_else(Response::from_error);
        response.body.clear();
        Ok(response)
    } else {
        operation
    }
}

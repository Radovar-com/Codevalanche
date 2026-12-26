//! The runs routes' side of the command receipts (`runtime/command_receipts.rs`):
//! a POST carrying `x-codevalanche-command-id` runs once per id; a retry of the
//! same id answers the stored reply, marked `x-codevalanche-command-replayed`.
//! A POST without the header is dispatched exactly as before.
use crate::{
    http::{response::AgentResponse, AgentRequest},
    runtime::command_receipts::{Receipted, StoredAnswer},
    workspace::BodyState,
    AgentContext,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::time::Instant;

/// The client's id for one user action, the same on every retry of it.
pub const COMMAND_ID_HEADER: &str = "x-codevalanche-command-id";
/// Who sent it, set by the bridge (`device:<id>`); the desktop window sends none.
pub const COMMAND_SCOPE_HEADER: &str = "x-codevalanche-command-scope";
/// Present on an answer that was stored, not produced again.
pub const COMMAND_REPLAYED_HEADER: &str = "x-codevalanche-command-replayed";
pub(super) const COMMAND_ID_MAX_BYTES: usize = 160;
pub(super) const COMMAND_SCOPE_MAX_BYTES: usize = 200;
pub(super) const COMMAND_ID_INVALID: &str = "command_id_invalid";
pub(super) const COMMAND_ID_CONFLICT: &str = "command_id_conflict";
pub(super) const COMMAND_IN_PROGRESS: &str = "command_in_progress";

fn valid_id(id: &str) -> bool {
    (1..=COMMAND_ID_MAX_BYTES).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

fn valid_scope(scope: &str) -> bool {
    scope.len() <= COMMAND_SCOPE_MAX_BYTES && scope.bytes().all(|b| b.is_ascii_graphic())
}

fn header<'a>(request: &'a AgentRequest, name: &str) -> Option<&'a str> {
    request
        .headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim())
}

fn refusal(error: &str) -> AgentResponse {
    let mut response = AgentResponse::json(if error == COMMAND_ID_INVALID { 400 } else { 409 }, &json!({"ok":false,"error":error}));
    response.headers.insert("cache-control".into(), "no-store, max-age=0".into());
    response
}

/// The receipt key and the command's fingerprint, or `None` for a request
/// that names no command id (it is dispatched as before).
fn command_of(ctx: &AgentContext, request: &AgentRequest) -> Option<Result<(String, String), AgentResponse>> {
    if request.method != "POST" {
        return None;
    }
    let id = header(request, COMMAND_ID_HEADER)?;
    let scope = header(request, COMMAND_SCOPE_HEADER).unwrap_or("desktop");
    if !valid_id(id) || !valid_scope(scope) {
        return Some(Err(refusal(COMMAND_ID_INVALID)));
    }
    // Scoped by profile and account, then by the sender: one user's id never
    // names another user's command.
    let key = format!(
        "{}\u{0}{}\u{0}{}\u{0}{}\u{0}{}",
        ctx.projects.profile_dir.display(),
        ctx.projects.tenant_id,
        ctx.projects.owner_id,
        scope,
        id
    );
    let body = match &request.body {
        BodyState::Json(value) => codevalanche_projects::fs::json_stringify(value, false),
        BodyState::Absent => String::new(),
        _ => "\u{0}malformed".into(),
    };
    let digest = Sha256::digest(body.as_bytes());
    let fingerprint = format!("{} {} {:x}", request.method, request.path, digest);
    Some(Ok((key, fingerprint)))
}

/// Dispatches `request` through `dispatch`, once per command id.
pub(super) fn once(
    receipts: &crate::runtime::command_receipts::CommandReceipts,
    ctx: &AgentContext,
    request: &AgentRequest,
    dispatch: impl FnOnce() -> Option<AgentResponse>,
) -> Option<AgentResponse> {
    let (key, fingerprint) = match command_of(ctx, request) {
        None => return dispatch(),
        Some(Err(refused)) => return Some(refused),
        Some(Ok(command)) => command,
    };
    let answer = receipts.run(&key, &fingerprint, Instant::now(), || {
        dispatch().map(|response| StoredAnswer { status: response.status, headers: response.headers, body: response.body })
    });
    match answer {
        Receipted::Ran(answer) => answer.map(|a| AgentResponse { status: a.status, headers: a.headers, body: a.body }),
        Receipted::Replayed(a) => {
            let mut headers = a.headers;
            headers.insert(COMMAND_REPLAYED_HEADER.into(), "1".into());
            Some(AgentResponse { status: a.status, headers, body: a.body })
        }
        Receipted::Conflict => Some(refusal(COMMAND_ID_CONFLICT)),
        Receipted::InProgress => Some(refusal(COMMAND_IN_PROGRESS)),
    }
}

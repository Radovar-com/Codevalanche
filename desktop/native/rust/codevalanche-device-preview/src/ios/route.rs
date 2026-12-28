//! The `ios-preview` route's answers (Node: `.../workspaces/[workspaceId]/ios-preview/route.ts`).
use super::{
    request,
    service::{Previews, Source},
    simulator::Status,
    IosError,
};
use crate::{js, preview_replies as reply};

pub struct Answer {
    pub status: u16,
    pub body: String,
    /// `Cache-Control: no-store`
    pub no_store: bool,
}

fn failure(status: u16, code: &str) -> Answer {
    reply::ios_error(status, code)
}

/// GET only serializes the supplied snapshot.
pub fn status(status: &Status) -> Answer {
    reply::devices(status)
}

/// The public shell has no simulator. It always sets no-store on both replies.
pub fn excluded(post: bool) -> Answer {
    if post { Answer { no_store: true, ..failure(409, "ios_preview_unavailable") } } else { status(&Status::default()) }
}

/// `IOS_PREVIEW_ERROR_STATUS`.
fn error_status(code: &str) -> Option<u16> {
    Some(match code {
        "ios_observation_stale" | "ios_browser_grant_required" | "ios_input_sent_screenshot_failed" => 409,
        "ios_coordinates_invalid" | "ios_text_invalid" | "ios_model_invalid" | "ios_theme_invalid" | "ios_action_invalid" => 400,
        "ios_screenshot_too_large" => 413,
        "ios_scope_required" => 403,
        "ios_preview_capacity" => 503,
        _ => return None,
    })
}

/// `new URL(req.url).searchParams.get("expectedWorkspaceId")`.
pub fn expected_workspace_id(query: Option<&str>) -> Option<String> {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes()).find(|(key, _)| key == "expectedWorkspaceId").map(|(_, value)| value.into_owned())
}

pub struct Post<'a> {
    pub workspace_id: &'a str,
    /// The `expectedWorkspaceId` query value, when the request has one.
    pub expected_workspace_id: Option<&'a str>,
    pub body: &'a [u8],
    pub tenant_id: &'a str,
    pub user_id: &'a str,
    /// The client went away (`req.signal.aborted`).
    pub aborted: bool,
}

/// `POST`: one action of the pane, by the person.
pub fn post(previews: &Previews, post: &Post<'_>) -> Answer {
    // verifyCodevalancheWorkspaceRequestAuthority: a request that declares nothing is accepted.
    let expected = js::trim(post.expected_workspace_id.unwrap_or(""));
    if !expected.is_empty() && expected != js::trim(post.workspace_id) {
        return failure(409, "workspace_authority_mismatch");
    }
    let body = match js::parse_body(post.body) {
        Ok(body) => body,
        Err(js::JsonFailure::Range) => return failure(400, "ios_action_invalid"),
        Err(js::JsonFailure::Syntax) => return reply::ios_invalid(),
    };
    let Some(action) = request::parse(&body) else { return failure(400, "ios_action_invalid") };
    let authorized = || !post.aborted;
    match previews.run(post.workspace_id, post.tenant_id, post.user_id, &action, &authorized, Source::Human) {
        Ok(frame) => reply::frame(post.workspace_id, &frame),
        Err(IosError(message)) => response_error(&message),
    }
}

pub(crate) fn response_error(message: &str) -> Answer {
    // Preserve the known reason, including a stale observation.
    match error_status(message) {
        Some(status) => failure(status, message),
        None => failure(409, "ios_preview_unavailable"),
    }
}

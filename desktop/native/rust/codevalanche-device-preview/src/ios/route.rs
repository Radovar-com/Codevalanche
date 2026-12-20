//! The `ios-preview` route's answers (Node: `.../workspaces/[workspaceId]/ios-preview/route.ts`).
use super::{
    controller::Frame,
    request,
    service::{Previews, Source},
    simulator::Status,
    IosError,
};
use crate::{js, ordered::Json};

pub struct Answer {
    pub status: u16,
    pub body: String,
    /// `Cache-Control: no-store`
    pub no_store: bool,
}

fn json(status: u16, body: Json, no_store: bool) -> Answer {
    Answer { status, body: body.render(), no_store }
}

fn failure(status: u16, code: &str) -> Answer {
    json(status, Json::object().with("ok", false).with("error", code), false)
}

/// `GET`: the simulator's status.
pub fn status(status: &Status) -> Answer {
    Answer { status: 200, body: status.json(), no_store: true }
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

fn frame_json(frame: &Frame) -> Json {
    let selection = Json::object()
        .with("model", frame.selection.model.as_str())
        .with("orientation", frame.selection.orientation.name())
        .with("theme", frame.selection.theme.name());
    let mut out = Json::object()
        .with("observationId", frame.observation_id.as_str())
        .with("image", frame.image.as_str())
        .with("width", u64::from(frame.width))
        .with("height", u64::from(frame.height))
        .with("selection", selection)
        .with("capturedAt", frame.captured_at);
    if let Some(active) = frame.agent_active {
        out.set("agentActive", active);
    }
    out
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
        Err(js::JsonFailure::Syntax) => {
            let issue = Json::object().with("code", "invalid_json").with("path", Json::Array(Vec::new())).with("message", "Request body is not valid JSON.");
            return json(400, Json::object().with("ok", false).with("error", "ios_action_invalid").with("issues", Json::Array(vec![issue])), false);
        }
    };
    let Some(action) = request::parse(&body) else { return failure(400, "ios_action_invalid") };
    let authorized = || !post.aborted;
    match previews.run(post.workspace_id, post.tenant_id, post.user_id, &action, &authorized, Source::Human) {
        Ok(frame) => json(200, Json::object().with("ok", true).with("workspaceId", post.workspace_id).with("frame", frame_json(&frame)), true),
        Err(IosError(message)) => {
            // The pane needs the real reason: a stale observation or bad coordinates is not "preview unavailable".
            let code = if error_status(&message).is_some() { message.as_str() } else { "ios_preview_unavailable" };
            failure(error_status(code).unwrap_or(409), code)
        }
    }
}

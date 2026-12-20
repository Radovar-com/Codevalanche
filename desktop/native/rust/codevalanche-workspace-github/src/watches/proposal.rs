//! An explicit transfer is gated twice. Resolve the real checkout and inspect
//! the provider outside the actor, then compare the pending event on its owner.
use super::*;
use sha2::{Digest, Sha256};

pub(super) fn scope(m: &Value, id: &str) -> String {
    let identity = json!([m["tenantId"], m["id"], id, m["rootDir"],
        m[codevalanche_projects::git::AGENT_COPY_ROOT]]);
    format!("{:x}", Sha256::digest(identity.to_string()))
}

pub(super) fn stale() -> Response {
    Response::json(409, json!({"ok":false,"code":"watch_fix_changed"}))
}

pub(super) fn validate(
    ctx: &Context,
    req: &Request,
    m: &Value,
    target: &Value,
    body: &mut Value,
) -> Result<bool, GithubError> {
    let Some(id) = target["conversationId"].as_str() else { return Ok(false) };
    if body["action"] == "acknowledge_fix" {
        let drafts = codevalanche_projects::studio::ui::handle_for_conversation(
            &ctx.projects, m, "GET", &Value::Null, Some(id),
        ).map_err(boundary::unknown)?;
        body["saved"] = drafts["composerDrafts"][id]["body"].clone();
        return Ok(body["saved"].is_string() && body["runId"].is_null());
    }
    let root = workspace_root(m).map_err(boundary::unknown)?;
    let detail = transport::get(ctx, req, &root, target["number"].as_u64().unwrap_or_default())?;
    let settings = git_settings(ctx, m).map_err(boundary::unknown)?;
    let plan = watch::watch_plan(&detail, &settings["effective"], &Value::Null);
    if detail["number"] != target["number"] || detail["state"] != "open"
        || detail["headSha"] != body["headSha"] || detail["headRefName"] != body["headRefName"]
        || detail["url"] != body["url"]
        || plan["action"] != "start_fix" || plan["fixKey"] != body["fixKey"]
    {
        return Ok(false);
    }
    let (Some(branch), Some(sha)) = (detail["headRefName"].as_str(), detail["headSha"].as_str()) else {
        return Ok(false);
    };
    if branch.is_empty() || sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(false);
    }
    // One Git observation. A detached HEAD has no starred ref. Never switch,
    // fetch or reset a checkout to make it fit a previously watched PR.
    let reference = format!("refs/heads/{branch}");
    let listing = transport::checked_git(ctx, req, &root,
        &["for-each-ref", "--format=%(HEAD) %(objectname) %(refname)", &reference], None, 15000)?;
    let expected = format!("* {sha} {reference}");
    body["fresh"] = plan["prompt"].clone();
    Ok(listing.lines().any(|line| line == expected))
}

pub(super) fn pending(status: &Value, target: &Value, body: &Value) -> bool {
    let pending = &status["pendingFix"];
    if status["active"] != true || !status["lastError"].is_null()
        || pending["fixKey"] != body["fixKey"] || !pending["acknowledgedAt"].is_null()
    {
        return false;
    }
    // Older explicit run receipts have neither a pinned checkout nor a draft.
    if status["scopeHash"].is_null() && target["scopeHash"].is_null() {
        return body["action"] == "acknowledge_fix" && body["runId"].is_string();
    }
    if (status["scopeHash"].is_string() && status["scopeHash"] != target["scopeHash"])
        || (status["conversationId"].is_string() && status["conversationId"] != target["conversationId"])
    {
        return false;
    }
    body["action"] != "review_fix" || body["conversationId"] == target["conversationId"]
}

pub(super) fn matches(status: &Value, target: &Value, body: &Value) -> bool {
    if !pending(status, target, body) {
        return false;
    }
    if body["action"] == "review_fix" {
        body["fresh"].is_string()
    } else if target["scopeHash"].is_string() {
        body["saved"] == status["pendingFix"]["prompt"]
    } else {
        body["runId"].is_string()
    }
}

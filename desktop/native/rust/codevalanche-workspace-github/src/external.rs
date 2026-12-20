//! Narrow bindings for the existing FN1 external-operation seam. Generic Git
//! fetch/pull/push/commit_and_push remain FN1 operations for arbitrary remotes.
use super::*;
use codevalanche_github::activity::{self, HttpRequest, HttpResponse, HttpTransport};
use codevalanche_workspace_web_core::{ProjectsError, WebResult};
struct Http<'a>(&'a mut dyn HttpTransport);
impl HttpTransport for Http<'_> {
    fn get(&mut self, request: &HttpRequest) -> codevalanche_github::Result<HttpResponse> {
        self.0.get(request)
    }
    fn get_many(
        &mut self,
        requests: &[HttpRequest],
    ) -> Vec<codevalanche_github::Result<HttpResponse>> {
        self.0.get_many(requests)
    }
}
fn domain_error(e: GithubError) -> ProjectsError {
    ProjectsError::new(500, "", e.to_string())
}
pub(crate) fn current_pull_request(
    ctx: &Context,
    req: &Request,
    id: &str,
    http: &mut dyn HttpTransport,
) -> WebResult<Response> {
    if !matches!(req.method.as_str(), "GET" | "HEAD") {
        return Err(ProjectsError::new(
            405,
            "method_not_allowed",
            "Method not allowed",
        ));
    }
    let m = ctx.workspace(id, "workspace.read")?;
    // SOL-24n 0010: from an agent's conversation this reads its own copy.
    let m = codevalanche_projects::git::scope_to_agent_copy(&ctx.projects, m, req.query(codevalanche_projects::git::AGENT_COPY_QUERY));
    let root = workspace_root(&m)?;
    let state = codevalanche_projects::git::handle(
        &ctx.projects,
        &m,
        "GET",
        "",
        &BTreeMap::from([("view".into(), "activity-git".into())]),
        &Value::Null,
    )?["state"]
        .clone();
    let remote = if state["initialized"] == true && !state["currentBranch"].is_null() {
        transport::checked_git(ctx, req, &root, &["remote", "-v"], None, 30000)
            .map_err(domain_error)?
    } else {
        String::new()
    };
    let token = ctx.github.as_ref().map(|access| access.token.as_str());
    Ok(Response::json(
        200,
        json!({"ok":true,"pullRequest":activity::read(&mut Http(http),&state,&remote,token)}),
    ))
}
fn known(code: &str, error: impl Into<String>) -> Response {
    Response::json(409, json!({"ok":false,"code":code,"error":error.into()}))
}
pub(crate) fn suggest_commit(
    ctx: &Context,
    req: &Request,
    id: &str,
    body: &Value,
) -> WebResult<Response> {
    if req.method != "POST"
        || body["action"] != "suggest-commit-message"
        || body.get("surface").is_some()
    {
        return Err(ProjectsError::new(
            400,
            "action_invalid",
            "This binding requires the suggest-commit-message action.",
        ));
    }
    let m = ctx.workspace(id, "workspace.edit")?;
    // SOL-24n 0010: from an agent's conversation this reads its own copy.
    let m = codevalanche_projects::git::scope_to_agent_copy(&ctx.projects, m, req.query(codevalanche_projects::git::AGENT_COPY_QUERY));
    // Reuse FN1's incumbent bounded request schema before invoking any model.
    if let Err(e) =
        codevalanche_projects::git::handle(&ctx.projects, &m, "POST", "", &BTreeMap::new(), body)
    {
        if e.code != "git_external_owner_unavailable" {
            return Err(e);
        }
    }
    let settings = git_settings(ctx, &m)?;
    let model = boundary::trim(body["modelId"].as_str().unwrap_or(""));
    let model = if model.is_empty() {
        boundary::trim(ctx.default_model_id.as_deref().unwrap_or(""))
    } else {
        model
    };
    if model.is_empty() || model == "auto" {
        return Ok(known("model_not_configured","Choose a default model in Settings (not Auto) so Codevalanche knows which model writes the message."));
    }
    let root = workspace_root(&m)?;
    let read = |args: &[&str]| {
        transport::checked_git(ctx, req, &root, args, None, 30000).map_err(domain_error)
    };
    let stat = read(&["diff", "--cached", "--stat"])?;
    let patch = read(&["diff", "--cached", "--find-renames"])?;
    let branch = read(&["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default();
    if stat.trim().is_empty() && patch.trim().is_empty() {
        return Ok(known(
            "nothing_staged",
            "Stage at least one file before generating a commit message.",
        ));
    }
    let cut = String::from_utf16_lossy(&patch.encode_utf16().take(24000).collect::<Vec<_>>());
    let id = uuid::Uuid::new_v4().simple().to_string();
    let content=format!("Staged files (git diff --cached --stat):\n{}\n\nStaged diff (git diff --cached):\n```diff\n{}\n```",if stat.trim().is_empty(){"(no stat available)"}else{stat.trim()},cut.trim_end());
    let mut lines = vec![];
    if !branch.trim().is_empty() && branch.trim() != "HEAD" {
        lines.push(format!("Branch: {}", branch.trim()))
    }
    lines.push(
        codevalanche_github::task::envelope(
            "the repository's staged changes (file names and diff)",
            &content,
            &id[..16],
        )
        .map_err(domain_error)?,
    );
    if patch.encode_utf16().count() > 24000 {
        lines.push(
            "(The diff was truncated for length; describe what is visible and the file list.)"
                .into(),
        )
    }
    let instructions = settings["effective"]["commitInstructions"]
        .as_str()
        .unwrap_or("")
        .trim();
    if !instructions.is_empty() {
        lines.extend([
            String::new(),
            "Commit message instructions from the user (follow these exactly):".into(),
            instructions.into(),
        ])
    }
    lines.extend([String::new(), "Write the commit message now.".into()]);
    let system="You write Git commit messages for a change the user has already staged. Answer with the commit message only: a subject line of at most 72 characters, then, only when the change needs it, a blank line and a short body that says what changed and why. No code fences, no quotes around the message, no preamble, no trailing sign-off. Describe the change as it is in the diff; never invent work that is not in the diff.";
    let answer = ctx.generation.generate(
        &ctx.projects,
        codevalanche_workspace_web_core::GenerationKind::CommitMessage,
        model,
        system,
        &lines.join("\n"),
        &req.cancelled,
    )?;
    let message = sanitize(&answer.text);
    if message.is_empty() {
        return Ok(known(
            "model_empty_answer",
            "The model returned an empty commit message. Try again or write one by hand.",
        ));
    }
    Ok(Response::json(
        200,
        json!({"ok":true,"suggestion":{"message":message,"modelId":answer.model_id,"instructionsApplied":!instructions.is_empty(),"instructionsSource":settings["sources"]["commitInstructions"]}}),
    ))
}
fn sanitize(raw: &str) -> String {
    let mut text = raw
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim()
        .to_owned();
    if let Some(c) = regex::Regex::new(r"(?s)^```[a-zA-Z]*\n(.*?)\n```$")
        .unwrap()
        .captures(&text)
    {
        text = c[1].trim().into()
    }
    if !text.contains('\n')
        && text.len() >= 2
        && text.starts_with(['\"', '\'', '`'])
        && text.ends_with(['\"', '\'', '`'])
    {
        text = text[1..text.len() - 1].trim().into()
    }
    text = regex::Regex::new(r"(?i)^(commit message|subject)\s*:\s*")
        .unwrap()
        .replace(&text, "")
        .replace('\0', "");
    text = regex::Regex::new(r"\n{3,}")
        .unwrap()
        .replace_all(&text, "\n\n")
        .into_owned();
    if text.len() > 4096 {
        let mut size = 0;
        let mut lines = vec![];
        for line in text.split('\n') {
            size += line.len() + 1;
            if size > 4096 {
                break;
            }
            lines.push(line)
        }
        text = lines.join("\n").trim().into()
    }
    text
}

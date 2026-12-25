//! In-process GitHub HTTP domain. The native host owns session admission and tokens.
#![forbid(unsafe_code)]
mod boundary;
mod external;
pub mod files;
mod imports;
mod lifecycle;
mod pull_request_comments;
mod pull_request_template;
mod transport;
mod watches;
pub use boundary::route_contract;
/// The GitHub read model whose transport port the trusted host binds.
pub use codevalanche_github as github_model;
use codevalanche_github::{client::GithubClient, GithubError};
use codevalanche_workspace_web_core::{
    workspace_root, Context, Params, Request, Response, RouteDefinition,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, Weak},
};
pub static ROUTES: &[RouteDefinition] = &[
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/github-task",
        methods: &[("POST", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/pull-requests",
        methods: &[("GET", "workspace.read"), ("POST", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/pull-requests/[number]",
        methods: &[("GET", "workspace.read"), ("POST", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/pull-requests/[number]/files",
        methods: &[("GET", "workspace.read")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/pull-requests/[number]/watch",
        methods: &[("GET", "workspace.read"), ("POST", "workspace.edit")],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/import-github",
        methods: &[("POST", "workspace.edit")],
    },
];
fn system_clock_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

fn git_settings(ctx: &Context, workspace: &Value) -> codevalanche_projects::ProjectsResult<Value> {
    codevalanche_projects::git::settings_from_launch(&ctx.projects, workspace, &ctx.environment)
}

/// The files route around [`files::read`]: the number, then the identity query,
/// then the workspace (`open`, which also binds the `gh` runner to its root),
/// then the bounded read, in the route's own order. The workspace, the clock
/// and the `gh` runner are ports: the service binds them to the host, and the
/// replay of Node's recordings scripts them.
pub fn pull_request_files<'a>(
    number: Option<&str>,
    url: &str,
    budget_ms: Option<f64>,
    clock: &mut dyn FnMut() -> f64,
    open: &mut dyn FnMut() -> Result<Box<dyn files::StatsGh + 'a>, GithubError>,
) -> Response {
    let result = (|| -> Result<Response, GithubError> {
        let number = boundary::number(number)?;
        let (head, base) = boundary::file_identity(url)?;
        let mut gh = open()?;
        let statistics = files::read(number, &head, &base, budget_ms, clock, &mut *gh)?;
        Ok(Response::json(200, json!({"ok":true,"statistics":statistics})))
    })();
    result.unwrap_or_else(|error| boundary::refusal(&error))
}

#[derive(Default)]
pub struct GithubService {
    watches: Mutex<BTreeMap<String, watches::WatchOwner>>,
    watch_suspensions: Mutex<BTreeSet<String>>,
    mutations: Mutex<BTreeMap<String, Weak<Mutex<()>>>>,
}
impl GithubService {
    pub fn new() -> Self {
        Self::default()
    }
    fn mutation_lock(&self, key: String) -> Result<Arc<Mutex<()>>, GithubError> {
        let mut locks = self.mutations.lock().map_err(|_| {
            GithubError::new(
                "pull_request_unavailable",
                "GitHub mutation lock is unavailable.",
            )
        })?;
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            return Ok(lock);
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        Ok(lock)
    }
    /// Called by the trusted native host after boot and whenever account or
    /// GitHub authority changes. Route access also refreshes the owner.
    pub fn resume_watches(&self, ctx: &Context) -> codevalanche_workspace_web_core::WebResult<()> {
        watches::resume(self, ctx)
            .map_err(|e| codevalanche_workspace_web_core::ProjectsError::new(503, e.code, e.detail))
    }
    /// Stop this native owner before fallback or shutdown, retaining the kept
    /// watches for a later explicit resume.
    pub fn suspend_watches(&self, ctx: &Context) -> codevalanche_workspace_web_core::WebResult<()> {
        watches::suspend(self, ctx)
            .map_err(|e| codevalanche_workspace_web_core::ProjectsError::new(503, e.code, e.detail))
    }
    /// FN1's native host binds this read to its governed `remote_api` transport.
    pub fn current_pull_request(
        &self,
        ctx: &Context,
        req: &Request,
        workspace_id: &str,
        http: &mut dyn codevalanche_github::activity::HttpTransport,
    ) -> codevalanche_workspace_web_core::WebResult<Response> {
        external::current_pull_request(ctx, req, workspace_id, http)
    }
    /// One-shot text suggestion through the FN2/3 host's metered model port.
    pub fn suggest_commit_message(
        &self,
        ctx: &Context,
        req: &Request,
        workspace_id: &str,
        body: &Value,
    ) -> codevalanche_workspace_web_core::WebResult<Response> {
        external::suggest_commit(ctx, req, workspace_id, body)
    }
    pub fn handle(&self, ctx: &Context, req: &Request, params: &Params) -> Response {
        if req.path.ends_with("/import-github") {
            return imports::handle(self, ctx, req);
        }
        if params.number.is_some() && req.path.ends_with("/files") {
            return self.pull_request_files(ctx, req, params);
        }
        let task = req.path.ends_with("/github-task");
        if task {
            return self.task(ctx, req, params);
        }
        match self.pull_requests(ctx, req, params) {
            Ok(response) => response,
            Err(error) => boundary::refusal(&error),
        }
    }
    fn pull_requests(
        &self,
        ctx: &Context,
        req: &Request,
        params: &Params,
    ) -> Result<Response, GithubError> {
        let mut body = Value::Null;
        if req.method == "POST" {
            body = req.json().unwrap_or(Value::Null);
            if req.path.ends_with("/watch") {
                if !boundary::watch_body(&body) {
                    return Ok(Response::json(
                        400,
                        json!({"ok":false,"code":"request_invalid","error":"watch_request_invalid"}),
                    ));
                }
            } else if params.number.is_some() {
                if !boundary::review_body(&body) && !boundary::merge_body(&body) && !boundary::line_comment_body(&body) {
                    return Ok(Response::json(
                        400,
                        json!({"ok":false,"code":"request_invalid","error":"A pull request action must be a review, a merge or a line comment."}),
                    ));
                }
            } else if !boundary::create_body(&body) && !boundary::generate_body(&body) {
                return Ok(Response::json(
                    400,
                    json!({"ok":false,"code":"request_invalid","error":"Invalid pull request creation request."}),
                ));
            }
        }
        let m = ctx
            .workspace(
                params.workspace_id.as_deref().unwrap_or(""),
                if req.method == "POST" {
                    "workspace.edit"
                } else {
                    "workspace.read"
                },
            )
            .map_err(boundary::unknown)?;
        // SOL-24n 0010: from an agent's conversation, its pull request is its own copy's.
        let m = codevalanche_projects::git::scope_to_agent_copy(&ctx.projects, m, req.query(codevalanche_projects::git::AGENT_COPY_QUERY));
        let root = workspace_root(&m).map_err(boundary::unknown)?;
        if req.path.ends_with("/watch") {
            let number = boundary::number(params.number.as_deref())?;
            return watches::handle(self, ctx, req, &m, number, &body);
        }
        if let Some(raw) = params.number.as_deref() {
            let number = boundary::number(Some(raw))?;
            if req.method == "POST" && body["action"] == "merge" {
                transport::merge(ctx, req, &root, number, (body["method"].as_str().unwrap_or(""), body["headSha"].as_str().unwrap_or("")))?;
                let local_sync = transport::sync_default_branch_after_merge(ctx, req, &root);
                return Ok(Response::json(200, json!({"ok":true,"localSync":local_sync})));
            }
            if req.method == "POST" && body["action"] == "line_comment" {
                transport::line_comment(ctx, req, &root, number, &body)?;
                return Ok(Response::json(200, json!({"ok":true})));
            }
            if req.method == "POST" {
                transport::review(ctx, req, &root, number, body["event"].as_str().unwrap_or(""), body["body"].as_str().unwrap_or(""))?;
                return Ok(Response::json(200, json!({"ok":true})));
            }
            let mut detail = transport::get(ctx, req, &root, number)?;
            let (comments, incomplete) = pull_request_comments::comments(ctx, req, &root, number);
            detail["reviewComments"] = comments;
            if incomplete {
                detail["reviewCommentsIncomplete"] = json!(true);
            }
            return Ok(Response::json(
                200,
                json!({"ok":true,"pullRequest":detail}),
            ));
        }
        if req.method == "GET" || req.method == "HEAD" {
            if req.query("view") == Some("template") {
                let mut draft = json!({});
                let template = pull_request_template::fill_template(&root, &mut draft)?;
                let model = boundary::trim(ctx.default_model_id.as_deref().unwrap_or(""));
                return Ok(Response::json(200, json!({
                    "ok":true, "template":template, "body":draft["body"],
                    "canGenerate": !model.is_empty() && model != "auto"
                })));
            }
            let state = boundary::state(req.query("state"))?;
            let limit = boundary::limit(req.query("limit"))?;
            let mut filter = json!({"state":state,"limit":limit});
            if let Some(head) = req.query("headRefName").filter(|s| !s.is_empty()) {
                filter["headRefName"] = json!(head)
            }
            let rows = transport::list(ctx, req, &root, &filter)?;
            return Ok(Response::json(
                200,
                json!({"ok":true,"state":state,"count":rows.as_array().map_or(0,Vec::len),"pullRequests":rows}),
            ));
        }
        if boundary::generate_body(&body) {
            return lifecycle::generate(ctx, req, &m, &body);
        }
        let lock = self.mutation_lock(format!("activity-git:{}", root.to_string_lossy()))?;
        let _lock = lock.lock().map_err(|_| {
            GithubError::new(
                "pull_request_unavailable",
                "GitHub mutation lock is unavailable.",
            )
        })?;
        let settings =
            git_settings(ctx, &m).map_err(boundary::unknown)?;
        if body.get("draft").is_none() {
            body["draft"] = settings["effective"]["createDraftPullRequests"].clone()
        }
        if body.get("lifecycle").is_some() {
            return lifecycle::publish(ctx, req, &m, &body, &settings);
        }
        // create_client can publish a branch. Resolve the body before it runs.
        let template = pull_request_template::fill_template(&root, &mut body)?;
        let (mut client, head) = transport::create_client(ctx, req, &root)?;
        body["head"] = json!(head);
        let url = client.create(&body)?;
        Ok(Response::json(
            201,
            json!({"ok":true,"pullRequest":{"url":url,"template":template}}),
        ))
    }
    /// `GET pull-requests/[number]/files` over the workspace's `gh`.
    fn pull_request_files(&self, ctx: &Context, req: &Request, params: &Params) -> Response {
        let mut open = || -> Result<Box<dyn files::StatsGh + '_>, GithubError> {
            let m = ctx
                .workspace(params.workspace_id.as_deref().unwrap_or(""), "workspace.read")
                .map_err(boundary::unknown)?;
            let root = workspace_root(&m).map_err(boundary::unknown)?;
            Ok(Box::new(transport::StatsRunner { ctx, cancelled: &req.cancelled, root }))
        };
        let mut clock = system_clock_ms;
        pull_request_files(params.number.as_deref(), &req.url, None, &mut clock, &mut open)
    }
    fn task(&self, ctx: &Context, req: &Request, params: &Params) -> Response {
        if req
            .header("content-length")
            .and_then(|s| s.parse::<f64>().ok())
            .is_some_and(|n| n > 100_000.0)
        {
            return Response::json(413, json!({"ok":false,"code":"request_invalid"}));
        }
        let result = (|| -> Result<Response, GithubError> {
            // JSON parse errors deliberately follow the incumbent task route catch path.
            let body = req
                .json()
                .map_err(|_| GithubError::new("provider_failed", "Invalid JSON"))?;
            if !boundary::task_body(&body) {
                return Ok(Response::json(
                    400,
                    json!({"ok":false,"code":"request_invalid"}),
                ));
            }
            let m = ctx
                .workspace(
                    params.workspace_id.as_deref().unwrap_or(""),
                    "workspace.edit",
                )
                .map_err(boundary::unknown)?;
            let root = workspace_root(&m).map_err(boundary::unknown)?;
            let input = body["input"].as_str().unwrap();
            let mut target = codevalanche_github::task::target(input, None);
            if target.is_null() {
                if !boundary::issue_shortcut(input) {
                    return Err(GithubError::request("github_task_input_invalid"));
                }
                let repository = transport::task_repository(ctx, req, &root)?;
                target = codevalanche_github::task::target(input, Some(&repository));
            } else if target["kind"] == "issue" {
                // A pasted issue and a confirmed reply have the same scope as /issue.
                let origin = transport::task_repository(ctx, req, &root)?;
                if !target["repository"]
                    .as_str()
                    .is_some_and(|repository| repository.eq_ignore_ascii_case(&origin))
                {
                    return Err(GithubError::new("issue_project_mismatch", "github_task_origin"));
                }
            }
            if target.is_null() {
                return Err(GithubError::request("github_task_input_invalid"));
            }
            let repository = target["repository"].as_str().unwrap();
            let mut client = transport::client(ctx, req, &root, repository)?;
            if body["action"] == "comment" {
                client.comment(
                    &target,
                    boundary::trim(body["body"].as_str().unwrap()),
                    true,
                )?;
                Ok(Response::json(200, json!({"ok":true})))
            } else {
                let id = uuid::Uuid::new_v4().simple().to_string();
                let task = client.read_task(&target, &id[..16])?;
                Ok(Response::json(200, json!({"ok":true,"task":task})))
            }
        })();
        result.unwrap_or_else(|e|Response::json(if e.code=="request_invalid"{400}else{422},json!({"ok":false,"code":if e.code=="pull_request_unavailable"{"provider_failed"}else{&e.code}})))
    }
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/git/fn6-github-unit.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/git/fn6-github-pr-reads.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/git/fn6-ignored-files-kept.rs"
    ));
}

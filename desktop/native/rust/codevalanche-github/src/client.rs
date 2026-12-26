use crate::{
    args::{PR_ADOPTION_FIELDS, PR_ADOPTION_LIMIT},
    error::{classify_failure, CommandResult},
    model,
    source::valid_repository,
    GithubError, Result,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The existing native command authority implements this port. A request carries
/// the caller's token; implementations must not load an account or credential store.
/// Output is bounded across stdout+stderr, and a timed-out invocation is collected.
pub trait GhTransport {
    fn execute(&mut self, request: GhRequest<'_>) -> Result<CommandResult>;
}
pub struct GhRequest<'a> {
    pub args: &'a [String],
    pub cwd: &'a Path,
    pub timeout_ms: u64,
    pub max_bytes: usize,
    pub token: &'a str,
}
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_MAX_BYTES: usize = 8 * 1024 * 1024;
pub struct GithubClient<T> {
    pub transport: T,
    repository: String,
    cwd: PathBuf,
    token: String,
}
impl<T: GhTransport> GithubClient<T> {
    pub fn new(
        transport: T,
        repository: &str,
        cwd: impl Into<PathBuf>,
        token: &str,
    ) -> Result<Self> {
        let cwd = cwd.into();
        if !valid_repository(repository) {
            return Err(GithubError::request("gh_repository_identity_invalid"));
        }
        if !cwd.is_absolute() {
            return Err(GithubError::request("gh_repository_path_invalid"));
        }
        Ok(Self {
            transport,
            repository: repository.into(),
            cwd,
            token: token.trim().into(),
        })
    }
    pub fn repository(&self) -> &str {
        &self.repository
    }
    fn execute(
        &mut self,
        args: Vec<String>,
        timeout_ms: u64,
        max_bytes: usize,
    ) -> Result<CommandResult> {
        crate::args::assert_allowed(&args, Some(&self.repository))?;
        if self.token.is_empty() {
            return Err(GithubError::new(
                "provider_unauthenticated",
                "Sign in to GitHub before reading pull requests (gh auth login).",
            ));
        }
        let result = self.transport.execute(GhRequest {
            args: &args,
            cwd: &self.cwd,
            timeout_ms,
            max_bytes,
            token: &self.token,
        })?;
        if result.stdout.len().saturating_add(result.stderr.len()) > max_bytes {
            return Err(GithubError::new(
                "provider_unavailable",
                "The GitHub CLI output exceeded its buffer limit.",
            ));
        }
        Ok(result)
    }
    pub fn run(
        &mut self,
        args: Vec<String>,
        timeout_ms: u64,
        max_bytes: usize,
    ) -> Result<CommandResult> {
        let result = self.execute(args, timeout_ms, max_bytes)?;
        if result.exit_code != 0 {
            return Err(classify_failure(&result));
        }
        Ok(result)
    }
    fn json(&mut self, args: Vec<String>, timeout: u64, max: usize) -> Result<Value> {
        let result = self.run(args, timeout, max)?;
        serde_json::from_str(&result.stdout)
            .map_err(|_| GithubError::payload("GitHub returned invalid JSON"))
    }
    fn provider_json(&mut self, args: Vec<String>) -> Result<Value> {
        let result = self
            .execute(args, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES)
            .map_err(|error| {
                if self.token.is_empty() && error.code == "provider_unauthenticated" {
                    error
                } else {
                    GithubError::new("provider_unavailable", error.to_string())
                }
            })?;
        if result.exit_code != 0 {
            return Err(classify_failure(&result));
        }
        serde_json::from_str(&result.stdout)
            .map_err(|_| GithubError::payload("GitHub returned invalid JSON"))
    }
    pub fn list(&mut self, filter: &Value) -> Result<Value> {
        let args = model::list_args(filter)?;
        let v = self.provider_json(args)?;
        model::list(&v)
    }
    pub fn get(&mut self, number: u64) -> Result<Value> {
        let v = self.provider_json(model::view_args(&json!(number))?)?;
        model::detail(&v)
    }
    pub fn inspect(&mut self, timeout: u64) -> Result<Value> {
        self.run(
            vec![
                "auth".into(),
                "status".into(),
                "--hostname".into(),
                "github.com".into(),
            ],
            timeout.min(10_000),
            DEFAULT_MAX_BYTES,
        )?;
        let v = self.json(
            vec![
                "repo".into(),
                "view".into(),
                self.repository.clone(),
                "--json".into(),
                "defaultBranchRef,isPrivate,nameWithOwner,url".into(),
            ],
            timeout,
            DEFAULT_MAX_BYTES,
        )?;
        let branch = &v["defaultBranchRef"];
        if !v.is_object()
            || !(branch.is_null()
                || branch.is_object()
                    && branch["name"].as_str().is_some_and(|s| {
                        !s.starts_with(['-', '.'])
                            && crate::source::matches(r"^[A-Za-z0-9._/-]{1,255}$", s)
                    }))
            || !v["isPrivate"].is_boolean()
            || !v["nameWithOwner"].is_string()
            || !v["url"].is_string()
            || v.get("defaultBranchRef").is_none()
        {
            return Err(GithubError::payload("gh repository payload is incomplete"));
        }
        if !v["nameWithOwner"]
            .as_str()
            .unwrap()
            .eq_ignore_ascii_case(&self.repository)
            || !v["url"]
                .as_str()
                .unwrap()
                .eq_ignore_ascii_case(&format!("https://github.com/{}", self.repository))
        {
            return Err(GithubError::new(
                "repository_not_on_forge",
                "gh_repository_identity_mismatch",
            ));
        }
        Ok(
            json!({"defaultBranch":branch.get("name").cloned().unwrap_or(Value::Null),"visibility":if v["isPrivate"]==true{"private"}else{"public"},"nameWithOwner":v["nameWithOwner"],"url":v["url"]}),
        )
    }
    pub fn read_task(&mut self, target: &Value, envelope_id: &str) -> Result<Value> {
        crate::task::read(self, target, envelope_id)
    }
    pub fn comment(&mut self, target: &Value, body: &str, confirmed: bool) -> Result<()> {
        if !confirmed
            || crate::error::js_trim(body).is_empty()
            || crate::error::utf16_len(body) > 20000
            || crate::task::target(target["url"].as_str().unwrap_or(""), None) != *target
        {
            return Err(GithubError::request("github_task_confirmation_required"));
        }
        if !target["repository"]
            .as_str()
            .is_some_and(|r| r.eq_ignore_ascii_case(&self.repository))
        {
            return Err(GithubError::request("github_task_args_invalid"));
        }
        self.run(
            vec![
                target["kind"].as_str().unwrap_or("").into(),
                "comment".into(),
                target["number"].to_string(),
                "--repo".into(),
                self.repository.clone(),
                "--body".into(),
                body.into(),
            ],
            15_000,
            DEFAULT_MAX_BYTES,
        )?;
        Ok(())
    }
    pub fn create(&mut self, input: &Value) -> Result<String> {
        let title = crate::error::js_trim(input["title"].as_str().unwrap_or(""));
        if title.is_empty() || crate::error::utf16_len(title) > 256 || title.contains('\0') {
            return Err(GithubError::request("pull_request_title_invalid"));
        }
        let body = input["body"].as_str().unwrap_or("");
        if crate::error::utf16_len(body) > 20000 || body.contains('\0') {
            return Err(GithubError::request("pull_request_body_invalid"));
        }
        let args = create_args(
            &json!({"repository":self.repository,"head":input["head"],"title":title,"body":body,"base":input["base"],"draft":input["draft"]}),
        );
        let result = match self.run(args, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES) {
            Ok(result) => result,
            // A second click, or a create whose answer was lost, meets the pull
            // request already open for this branch: that one is the answer
            // (the create race), instead of "check GitHub before retrying".
            Err(error) if !matches!(error.code.as_str(), "request_invalid" | "provider_unauthenticated") => {
                return self.open_pull_request_for(input).ok_or(error);
            }
            Err(error) => return Err(error),
        };
        pull_request_url(&result.stdout)
            .map(|url| url.to_string())
            .ok_or_else(|| GithubError::payload("gh_pr_create_url_invalid"))
    }
    /// Recover only a unique open PR for the repository, head and any explicit base.
    fn open_pull_request_for(&mut self, input: &Value) -> Option<String> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Candidate {
            url: String,
            head_ref_name: String,
            base_ref_name: String,
            is_cross_repository: bool,
        }

        let head = input["head"].as_str()?;
        let base = input["base"].as_str();
        let mut args = vec![
            "pr".into(),
            "list".into(),
            "--json".into(),
            PR_ADOPTION_FIELDS.into(),
            "--repo".into(),
            self.repository.clone(),
            "--head".into(),
            head.into(),
            "--state".into(),
            "open".into(),
            "--limit".into(),
            PR_ADOPTION_LIMIT.to_string(),
        ];
        if let Some(base) = base {
            args.extend(["--base".into(), base.into()]);
        }
        let response = self.json(args, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES).ok()?;
        let rows: Vec<Candidate> = serde_json::from_value(response).ok()?;
        if rows.len() >= PR_ADOPTION_LIMIT {
            return None;
        }
        // The create command accepts an unqualified head in --repo. A fork
        // with the same branch name is a different source.
        let mut matching = rows.into_iter().filter(|row| {
            !row.is_cross_repository
                && row.head_ref_name == head
                && base.is_none_or(|base| row.base_ref_name == base)
        });
        let only = matching.next()?;
        if matching.next().is_some() {
            return None;
        }
        let url = pull_request_url(&only.url)?;
        let (repository, _) = url.path().trim_start_matches('/').rsplit_once("/pull/")?;
        repository
            .eq_ignore_ascii_case(&self.repository)
            .then(|| url.to_string())
    }
    pub fn merge(&mut self, number: u64, method: &str, head: &str) -> Result<()> {
        let args = crate::watch::watch_merge_args(&json!(number), method, head);
        let args: Vec<String> = serde_json::from_value(args)
            .map_err(|_| GithubError::request("pull_request_merge_method_invalid"))?;
        self.run(args, 60_000, DEFAULT_MAX_BYTES)?;
        Ok(())
    }
}
fn pull_request_url(raw: &str) -> Option<url::Url> {
    let url = url::Url::parse(raw.trim()).ok()?;
    (url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && crate::source::matches(r"^/[^/]+/[^/]+/pull/[1-9][0-9]*/?$", url.path()))
    .then_some(url)
}
pub fn create_args(input: &Value) -> Vec<String> {
    let mut args = vec!["pr".into(), "create".into()];
    for (k, f) in [
        ("repository", "--repo"),
        ("head", "--head"),
        ("title", "--title"),
        ("body", "--body"),
        ("base", "--base"),
    ] {
        if let Some(v) = input[k].as_str() {
            args.extend([f.into(), v.into()]);
        }
    }
    if input["draft"] == true {
        args.push("--draft".into())
    }
    args
}

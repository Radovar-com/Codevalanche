//! Activity's REST read model. Repository state and HTTP authority come from FN-6.
mod gitlab;
pub mod wire;

use crate::source::matches;
use crate::task::encode_component;
use crate::{GithubError, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use wire::{CommentKind, ConflictState, ForgeAnswer, ForgeCheck, ForgeComment, ForgeRepository, ForgeRequest};

/// The shared remote_api authority enforces these budgets, including queue/DNS
/// deadlines and pinned public addresses. No redirects or automatic retries.
#[derive(Debug, Clone, Copy)]
pub struct RemoteApiPolicy {
    pub max_concurrent: usize,
    pub max_queue: usize,
    pub queue_timeout_ms: u64,
    pub dns_timeout_ms: u64,
    pub response_headers_timeout_ms: u64,
    pub response_body_idle_timeout_ms: u64,
    pub response_total_timeout_ms: u64,
    pub max_request_bytes: usize,
    pub max_response_bytes: usize,
    pub max_redirects: usize,
}
pub const REMOTE_API_POLICY: RemoteApiPolicy = RemoteApiPolicy {
    max_concurrent: 8,
    max_queue: 32,
    queue_timeout_ms: 10_000,
    dns_timeout_ms: 5_000,
    response_headers_timeout_ms: 35_000,
    response_body_idle_timeout_ms: 35_000,
    response_total_timeout_ms: 310_000,
    max_request_bytes: 4 * 1024 * 1024,
    max_response_bytes: 64 * 1024 * 1024,
    max_redirects: 0,
};
pub struct HttpRequest {
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub cache: &'static str,
    pub policy: RemoteApiPolicy,
}
#[derive(Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}
pub trait HttpTransport {
    fn get(&mut self, request: &HttpRequest) -> Result<HttpResponse>;
    /// Dispatch every read concurrently, as Promise.all does, even if one fails.
    /// Return results in request order, using the shared remote_api lane budgets.
    fn get_many(&mut self, requests: &[HttpRequest]) -> Vec<Result<HttpResponse>>;
}
pub fn repository(remote: &str) -> Value {
    json!(github_repository(remote))
}
fn github_repository(remote: &str) -> Option<ForgeRepository> {
    let line = regex::Regex::new(r"^([^\s]+)\s+(.+?)\s+\(fetch\)$").ok()?;
    for text in remote.lines() {
        let Some(c) = line.captures(text.trim_end_matches('\r')) else {
            continue;
        };
        let name = &c[1];
        let raw = &c[2];
        if !matches(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", name) {
            continue;
        }
        let parts = if let Some(c) =
            regex::Regex::new(r"(?i)^git@github\.com:([^/\s]+)/([^/\s]+?)(?:\.git)?$")
                .ok()?
                .captures(raw)
        {
            Some((c[1].to_owned(), c[2].to_owned()))
        } else if let Ok(url) = url::Url::parse(raw) {
            if url.host_str() != Some("github.com")
                || !url.username().is_empty()
                || url.password().is_some()
            {
                continue;
            }
            let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
            if parts.len() != 2 {
                continue;
            }
            let repo = parts[1];
            Some((
                parts[0].into(),
                if repo.to_lowercase().ends_with(".git") {
                    repo[..repo.len() - 4].into()
                } else {
                    repo.into()
                },
            ))
        } else {
            None
        };
        if let Some((owner, repo)) = parts {
            if [&owner, &repo]
                .iter()
                .all(|s| matches(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$", s))
            {
                return Some(ForgeRepository {
                    owner,
                    repository: repo,
                    remote: name.to_owned(),
                    provider: None,
                    forge_origin: None,
                });
            }
        }
    }
    None
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn optional(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}
fn present(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn requested_reviewers(detail: &Value) -> Option<Vec<String>> {
    let users = detail["requested_reviewers"].as_array();
    let teams = detail["requested_teams"].as_array();
    if users.is_none() && teams.is_none() {
        return None;
    }
    Some(
        users
            .into_iter()
            .flatten()
            .filter_map(|user| present(&user["login"]))
            .chain(
                teams
                    .into_iter()
                    .flatten()
                    .filter_map(|team| present(&team["slug"])),
            )
            .map(str::to_owned)
            .collect(),
    )
}

fn check_runs(value: &Value) -> Result<Vec<ForgeCheck>> {
    let rows = value["check_runs"]
        .as_array()
        .ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?;
    Ok(rows
        .iter()
        .filter_map(|check| {
            let name = present(&check["name"])?;
            Some(ForgeCheck {
                name: name.to_owned(),
                status: present(&check["status"]).unwrap_or("unknown").to_owned(),
                conclusion: optional(&check["conclusion"]),
                url: safe_url(&check["html_url"]),
                source: None,
                app_name: present(&check["app"]["name"])
                    .or_else(|| present(&check["app"]["slug"]))
                    .map(str::to_owned),
            })
        })
        .collect())
}
fn positive(v: &Value) -> bool {
    v.as_f64().is_some_and(|v| v > 0.0 && v.fract() == 0.0)
}
fn count(v: &Value) -> Value {
    if v.as_f64().is_some_and(|v| v >= 0.0 && v.fract() == 0.0) {
        v.clone()
    } else {
        json!(0)
    }
}
fn safe_url(v: &Value) -> Option<String> {
    let url = url::Url::parse(v.as_str()?).ok()?;
    (url.scheme() == "https" && url.host_str() == Some("github.com")).then(|| url.to_string())
}
/// The most GitHub gives on one page.
const PER_PAGE: usize = 100;
const MAX_PAGES: usize = 10;
/// The rows of a list that has more than one page: GitHub gives the oldest
/// comments first, and a check that failed can be on any page. What was read
/// before a page that fails stays in `first`.
fn all_pages(first: &mut Value, key: Option<&str>, mut read: impl FnMut(usize) -> Result<Value>) -> Result<()> {
    fn rows<'a>(page: &'a mut Value, key: Option<&str>) -> Option<&'a mut Vec<Value>> {
        match key {
            Some(key) => page.get_mut(key)?.as_array_mut(),
            None => page.as_array_mut(),
        }
    }
    let mut full = rows(first, key).is_some_and(|rows| rows.len() == PER_PAGE);
    for page in 2..=MAX_PAGES {
        if !full { break }
        let mut next = read(page)?;
        let more = rows(&mut next, key).ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?;
        full = more.len() == PER_PAGE;
        if let Some(all) = rows(first, key) { all.append(more) }
    }
    Ok(())
}
/// One GitHub comments list as Activity and the PR panel show it (f30).
pub fn comments(value: &Value, kind: &str) -> Vec<Value> {
    forge_comments(value, kind == "review").into_iter().map(|row| json!(row)).collect()
}
fn forge_comments(value: &Value, review: bool) -> Vec<ForgeComment> {
    let rows = value.as_array().into_iter().flatten();
    rows.filter(|row| row.is_object() && positive(&row["id"]))
        .map(|row| ForgeComment {
            id: row["id"].clone(),
            kind: if review { CommentKind::Review } else { CommentKind::Issue },
            author: Some(s(&row["user"]["login"])).filter(|login| !login.is_empty()).unwrap_or("unknown").to_owned(),
            body: crate::error::utf16_prefix(s(&row["body"]), 2000),
            url: safe_url(&row["html_url"]),
            created_at: optional(&row["created_at"]),
            path: if review { optional(&row["path"]) } else { None },
            line: (review && positive(&row["line"])).then(|| row["line"].clone()),
        })
        .collect()
}
fn parse(response: Result<HttpResponse>) -> Result<Value> {
    let r = response?;
    if !(200..300).contains(&r.status) {
        return Err(GithubError::new(
            "provider_failed",
            format!("github_api_{}", r.status),
        ));
    }
    if r.body.len() > REMOTE_API_POLICY.max_response_bytes {
        return Err(GithubError::new(
            "provider_failed",
            "response_body_too_large",
        ));
    }
    serde_json::from_slice(&r.body)
        .map_err(|_| GithubError::payload("github_pull_request_shape_invalid"))
}
pub fn read(
    transport: &mut impl HttpTransport,
    state: &Value,
    remote: &str,
    token: Option<&str>,
) -> Value {
    json!(answer(transport, state, remote, token))
}
fn unavailable(reason: &str, repository: Option<ForgeRepository>) -> ForgeAnswer {
    ForgeAnswer { available: false, reason: Some(reason.to_owned()), repository, pull_request: None }
}
fn answer(
    transport: &mut impl HttpTransport,
    state: &Value,
    remote: &str,
    token: Option<&str>,
) -> ForgeAnswer {
    if state["initialized"] != true {
        return unavailable("repository_not_initialized", None);
    }
    let branch = s(&state["currentBranch"]);
    if branch.is_empty() {
        return unavailable("detached_head", None);
    }
    let repo = github_repository(remote);
    let upstream_remote = s(&state["upstream"]).split_once('/').map(|(name, _)| name);
    let mut gitlab = gitlab::remotes(remote);
    let selected = if repo.is_none() {
        let preferred = upstream_remote.unwrap_or("origin");
        gitlab.min_by_key(|candidate| candidate.name != preferred)
    } else {
        upstream_remote.and_then(|name| gitlab.find(|candidate| candidate.name == name))
    };
    if let Some(selected) = selected {
        return gitlab::read(transport, selected, branch);
    }
    let Some(repo) = repo else {
        return unavailable("github_remote_not_found", None);
    };
    let mut headers = BTreeMap::from([
        ("accept".into(), "application/vnd.github+json".into()),
        ("user-agent".into(), "Codevalanche-Studio-Activity".into()),
        ("x-github-api-version".into(), "2022-11-28".into()),
    ]);
    if let Some(token) = token.map(str::trim).filter(|s| !s.is_empty()) {
        headers.insert("authorization".into(), format!("Bearer {token}"));
    }
    let request = |suffix: &str| HttpRequest {
        url: format!(
            "https://api.github.com/repos/{}/{}/{suffix}",
            encode_component(&repo.owner),
            encode_component(&repo.repository)
        ),
        headers: headers.clone(),
        cache: "no-store",
        policy: REMOTE_API_POLICY,
    };
    let outcome = (|| -> Result<Option<ForgeRequest>> {
        let candidates = parse(transport.get(&request(&format!(
            "pulls?state=open&head={}&per_page=1",
            encode_component(&format!("{}:{branch}", &repo.owner))
        ))))?;
        let candidates = candidates
            .as_array()
            .ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?;
        let Some(candidate) = candidates.first() else {
            return Ok(None);
        };
        let number = &candidate["number"];
        if !positive(number) {
            return Err(GithubError::payload("github_pull_request_shape_invalid"));
        }
        let detail = parse(transport.get(&request(&format!("pulls/{number}"))))?;
        if !detail.is_object() {
            return Err(GithubError::payload("github_pull_request_shape_invalid"));
        }
        let sha = s(&detail["head"]["sha"]);
        let lists = [
            format!("commits/{}/check-runs", encode_component(sha)),
            format!("issues/{number}/comments"),
            format!("pulls/{number}/comments"),
        ];
        let requests = lists.each_ref().map(|list| request(&format!("{list}?per_page={PER_PAGE}")));
        let mut responses = transport.get_many(&requests).into_iter();
        let mut checks = parse(
            responses
                .next()
                .ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?,
        )?;
        let mut issue = parse(
            responses
                .next()
                .ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?,
        )?;
        let mut review = parse(
            responses
                .next()
                .ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?,
        )?;
        let mut rest = |list: usize, first: &mut Value, key: Option<&str>| {
            all_pages(first, key, |page| parse(transport.get(&request(&format!("{}?per_page={PER_PAGE}&page={page}", lists[list])))))
        };
        // Without all its checks the rest would look green; without its last
        // comments the pull request is still the one to show.
        rest(0, &mut checks, Some("check_runs"))?;
        let checks = check_runs(&checks)?;
        let incomplete = [rest(1, &mut issue, None), rest(2, &mut review, None)].iter().any(|read| read.is_err());
        let mut all = forge_comments(&issue, false);
        all.extend(forge_comments(&review, true));
        all.sort_by(|a, b| a.created_at.as_deref().unwrap_or("").cmp(b.created_at.as_deref().unwrap_or("")));
        let conflict_state = if detail["mergeable"] == false
            || s(&detail["mergeable_state"]).eq_ignore_ascii_case("dirty")
        {
            ConflictState::Conflicting
        } else if detail["mergeable"] == true {
            ConflictState::Mergeable
        } else {
            ConflictState::Unknown
        };
        Ok(Some(ForgeRequest {
            number: number.clone(),
            title: present(&detail["title"]).map(str::to_owned).unwrap_or_else(|| format!("Pull request #{number}")),
            url: safe_url(&detail["html_url"]).unwrap_or_default(),
            state: present(&detail["state"]).unwrap_or("open").to_owned(),
            draft: detail["draft"] == true,
            author: present(&detail["user"]["login"]).unwrap_or("unknown").to_owned(),
            base_branch: s(&detail["base"]["ref"]).to_owned(),
            head_branch: present(&detail["head"]["ref"]).unwrap_or(branch).to_owned(),
            head_sha: sha.to_owned(),
            conflict_state,
            checks,
            comments: all,
            comment_count: count(&detail["comments"]),
            review_comment_count: count(&detail["review_comments"]),
            requested_reviewers: requested_reviewers(&detail),
            review_comments_incomplete: incomplete.then_some(true),
            merge_blocked: s(&detail["mergeable_state"]).eq_ignore_ascii_case("blocked").then_some(true),
        }))
    })();
    match outcome {
        Ok(pull_request) => ForgeAnswer { available: true, reason: None, repository: Some(repo), pull_request },
        Err(e) => {
            let reason = e
                .detail
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || "_:-".contains(c) {
                        c
                    } else {
                        '_'
                    }
                })
                .take(160)
                .collect::<String>();
            unavailable(&reason, Some(repo))
        }
    }
}

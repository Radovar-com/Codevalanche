//! Activity's REST read model. Repository state and HTTP authority come from FN-6.
mod gitlab;

use crate::source::matches;
use crate::task::encode_component;
use crate::{GithubError, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;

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
    let line = regex::Regex::new(r"^([^\s]+)\s+(.+?)\s+\(fetch\)$").unwrap();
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
                .unwrap()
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
                return json!({"owner":owner,"repository":repo,"remote":name});
            }
        }
    }
    Value::Null
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn optional(v: &Value) -> Value {
    if v.is_string() {
        v.clone()
    } else {
        Value::Null
    }
}
fn present(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn requested_reviewers(detail: &Value) -> Option<Vec<&str>> {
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
            .collect(),
    )
}

fn check_runs(value: &Value) -> Result<Vec<Value>> {
    let rows = value["check_runs"]
        .as_array()
        .ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?;
    Ok(rows
        .iter()
        .filter_map(|check| {
            let name = present(&check["name"])?;
            let mut row = json!({
                "name": name,
                "status": present(&check["status"]).unwrap_or("unknown"),
                "conclusion": optional(&check["conclusion"]),
                "url": safe_url(&check["html_url"]),
            });
            if let Some(app) =
                present(&check["app"]["name"]).or_else(|| present(&check["app"]["slug"]))
            {
                row["appName"] = json!(app);
            }
            Some(row)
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
fn safe_url(v: &Value) -> Value {
    if let Some(raw) = v.as_str() {
        if let Ok(url) = url::Url::parse(raw) {
            if url.scheme() == "https" && url.host_str() == Some("github.com") {
                return json!(url.to_string());
            }
        }
    }
    Value::Null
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
    value.as_array().into_iter().flatten().filter(|v|v.is_object()&&positive(&v["id"])).map(|v|json!({"id":v["id"],"kind":kind,"author":if s(&v["user"]["login"]).is_empty(){"unknown"}else{s(&v["user"]["login"])},"body":crate::error::utf16_prefix(s(&v["body"]),2000),"url":safe_url(&v["html_url"]),"createdAt":optional(&v["created_at"]),"path":if kind=="review"{optional(&v["path"])}else{Value::Null},"line":if kind=="review"&&positive(&v["line"]){v["line"].clone()}else{Value::Null}})).collect()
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
    let unavailable = |reason: &str, repo: Value| json!({"available":false,"reason":reason,"repository":repo,"pullRequest":null});
    if state["initialized"] != true {
        return unavailable("repository_not_initialized", Value::Null);
    }
    let branch = s(&state["currentBranch"]);
    if branch.is_empty() {
        return unavailable("detached_head", Value::Null);
    }
    let repo = repository(remote);
    let upstream_remote = s(&state["upstream"]).split_once('/').map(|(name, _)| name);
    let mut gitlab = gitlab::remotes(remote);
    let selected = if repo.is_null() {
        let preferred = upstream_remote.unwrap_or("origin");
        gitlab.min_by_key(|candidate| candidate.name != preferred)
    } else {
        upstream_remote.and_then(|name| gitlab.find(|candidate| candidate.name == name))
    };
    if let Some(selected) = selected {
        return gitlab::read(transport, selected, branch);
    }
    if repo.is_null() {
        return unavailable("github_remote_not_found", repo);
    }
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
            encode_component(s(&repo["owner"])),
            encode_component(s(&repo["repository"]))
        ),
        headers: headers.clone(),
        cache: "no-store",
        policy: REMOTE_API_POLICY,
    };
    let outcome = (|| -> Result<Value> {
        let candidates = parse(transport.get(&request(&format!(
            "pulls?state=open&head={}&per_page=1",
            encode_component(&format!("{}:{branch}", s(&repo["owner"])))
        ))))?;
        let candidates = candidates
            .as_array()
            .ok_or_else(|| GithubError::payload("github_pull_request_shape_invalid"))?;
        let Some(candidate) = candidates.first() else {
            return Ok(Value::Null);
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
        let mut all = comments(&issue, "issue");
        all.extend(comments(&review, "review"));
        all.sort_by(|a, b| s(&a["createdAt"]).cmp(s(&b["createdAt"])));
        let conflict_state = if detail["mergeable"] == false
            || s(&detail["mergeable_state"]).eq_ignore_ascii_case("dirty")
        {
            "conflicting"
        } else if detail["mergeable"] == true {
            "mergeable"
        } else {
            "unknown"
        };
        let mut pull_request = json!({
            "number": number,
            "title": present(&detail["title"]).map(str::to_owned).unwrap_or_else(|| format!("Pull request #{number}")),
            "url": safe_url(&detail["html_url"]).as_str().unwrap_or(""),
            "state": present(&detail["state"]).unwrap_or("open"),
            "draft": detail["draft"] == true,
            "author": present(&detail["user"]["login"]).unwrap_or("unknown"),
            "baseBranch": s(&detail["base"]["ref"]),
            "headBranch": present(&detail["head"]["ref"]).unwrap_or(branch),
            "headSha": sha,
            "conflictState": conflict_state,
            "checks": checks,
            "comments": all,
            "commentCount": count(&detail["comments"]),
            "reviewCommentCount": count(&detail["review_comments"]),
        });
        if let Some(reviewers) = requested_reviewers(&detail) {
            pull_request["requestedReviewers"] = json!(reviewers);
        }
        if incomplete {
            pull_request["reviewCommentsIncomplete"] = json!(true);
        }
        if s(&detail["mergeable_state"]).eq_ignore_ascii_case("blocked") {
            pull_request["mergeBlocked"] = json!(true);
        }
        Ok(pull_request)
    })();
    match outcome {
        Ok(pr) => json!({"available":true,"reason":null,"repository":repo,"pullRequest":pr}),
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
            unavailable(&reason, repo)
        }
    }
}

use super::wire::{ConflictState, ForgeAnswer, ForgeCheck, ForgeProvider, ForgeRepository, ForgeRequest};
use super::{HttpRequest, HttpTransport, REMOTE_API_POLICY};
use crate::source::matches;
use crate::task::encode_component;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use url::Url;

pub(super) struct Remote {
    pub name: String,
    origin: String,
    project: String,
}

const GITLAB_ORIGIN: &str = "https://gitlab.com";

pub(super) fn remotes(output: &str) -> impl Iterator<Item = Remote> + '_ {
    output.lines().filter_map(|line| {
        let (name, raw) = line
            .strip_suffix(" (fetch)")?
            .split_once(char::is_whitespace)?;
        if !matches(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", name) {
            return None;
        }
        let raw = raw.trim_start();
        let (origin, path) = if let Some(path) = raw.strip_prefix("git@gitlab.com:") {
            (GITLAB_ORIGIN.to_owned(), path.to_owned())
        } else {
            let url = Url::parse(raw).ok()?;
            if url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
                return None;
            }
            let origin = match (url.scheme(), url.host_str(), url.port(), url.username()) {
                ("https", Some("gitlab.com"), None, "")
                | ("ssh", Some("gitlab.com"), None | Some(22), "git") => GITLAB_ORIGIN.to_owned(),
                ("http", Some("127.0.0.1"), Some(port), "")
                    if port != 0 && raw.starts_with("http://127.0.0.1:") =>
                {
                    url.origin().ascii_serialization()
                }
                _ => return None,
            };
            (origin, url.path().trim_start_matches('/').to_owned())
        };
        let project = path.strip_suffix(".git").unwrap_or(&path);
        if !project.contains('/')
            || project.len() > 512
            || !project
                .split('/')
                .all(|part| matches(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$", part))
        {
            return None;
        }
        Some(Remote {
            name: name.to_owned(),
            origin,
            project: project.to_owned(),
        })
    })
}

pub(super) fn read(transport: &mut impl HttpTransport, remote: Remote, branch: &str) -> ForgeAnswer {
    let (owner, project) = remote
        .project
        .rsplit_once('/')
        .expect("validated project path");
    let repository = ForgeRepository {
        owner: owner.to_owned(),
        repository: project.to_owned(),
        remote: remote.name.clone(),
        provider: Some(ForgeProvider::Gitlab),
        forge_origin: Some(remote.origin.clone()),
    };
    let base = format!(
        "{}/api/v4/projects/{}/merge_requests",
        remote.origin,
        encode_component(&remote.project)
    );
    let mut get = |suffix: &str| -> Result<Value, String> {
        let response = transport
            .get(&HttpRequest {
                url: format!("{base}{suffix}"),
                headers: BTreeMap::from([
                    ("accept".into(), "application/json".into()),
                    ("user-agent".into(), "Codevalanche-Studio-Activity".into()),
                ]),
                cache: "no-store",
                policy: super::RemoteApiPolicy {
                    response_total_timeout_ms: 4_000,
                    max_response_bytes: 1024 * 1024,
                    ..REMOTE_API_POLICY
                },
            })
            .map_err(|_| "gitlab_api_unreachable".to_owned())?;
        if !(200..300).contains(&response.status) {
            return Err(format!("gitlab_api_{}", response.status));
        }
        if response.body.len() > 1024 * 1024 {
            return Err("gitlab_api_invalid_response".into());
        }
        serde_json::from_slice(&response.body).map_err(|_| "gitlab_api_invalid_response".into())
    };
    let result = (|| {
        let invalid = || "gitlab_api_invalid_response".to_owned();
        let list = get(&format!(
            "?state=opened&scope=all&source_branch={}&per_page=20",
            encode_component(branch)
        ))?;
        let rows = list.as_array().ok_or_else(invalid)?;
        let mut candidate = None;
        for row in rows {
            let iid = row["iid"]
                .as_u64()
                .filter(|id| *id > 0)
                .ok_or_else(invalid)?;
            let source = row["source_project_id"].as_u64().ok_or_else(invalid)?;
            let target = row["target_project_id"].as_u64().ok_or_else(invalid)?;
            let source_branch = row["source_branch"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(invalid)?;
            if source_branch == branch && source == target {
                candidate = Some((iid, source));
                break;
            }
        }
        let Some((iid, project_id)) = candidate else {
            return Ok(None);
        };
        let detail = get(&format!("/{iid}"))?;
        let sha = super::s(&detail["sha"]);
        if detail["iid"] != iid
            || detail["source_project_id"] != project_id
            || detail["target_project_id"] != project_id
            || detail["source_branch"] != branch
            || super::s(&detail["target_branch"]).is_empty()
            || sha.is_empty()
            || super::s(&detail["title"]).is_empty()
        {
            return Err(invalid());
        }
        if detail["state"] == "closed" || detail["state"] == "merged" {
            return Ok(None);
        }
        if detail["state"] != "opened" {
            return Err(invalid());
        }
        let web_url = format!(
            "{}/{}/-/merge_requests/{iid}",
            remote.origin, remote.project
        );
        let url = if detail["web_url"] == web_url {
            web_url
        } else {
            String::new()
        };
        let conflict_state = match super::s(&detail["detailed_merge_status"]) {
            "conflict" => ConflictState::Conflicting,
            "mergeable" => ConflictState::Mergeable,
            _ if detail["has_conflicts"] == true => ConflictState::Conflicting,
            _ => ConflictState::Unknown,
        };
        Ok(Some(ForgeRequest {
            number: json!(iid),
            title: super::s(&detail["title"]).to_owned(),
            url,
            state: "opened".to_owned(),
            draft: detail["draft"] == true,
            author: super::s(&detail["author"]["username"]).to_owned(),
            base_branch: super::s(&detail["target_branch"]).to_owned(),
            head_branch: branch.to_owned(),
            head_sha: sha.to_owned(),
            conflict_state,
            checks: pipeline(&detail["head_pipeline"], sha),
            comments: vec![],
            comment_count: json!(0),
            review_comment_count: json!(0),
            requested_reviewers: None,
            review_comments_incomplete: None,
            merge_blocked: None,
        }))
    })();
    let repository = Some(repository);
    match result {
        Ok(pull_request) => ForgeAnswer { available: true, reason: None, repository, pull_request },
        Err(reason) => ForgeAnswer { available: false, reason: Some(reason), repository, pull_request: None },
    }
}

fn pipeline(head: &Value, sha: &str) -> Vec<ForgeCheck> {
    // A merged-results pipeline can have a different SHA from the MR source.
    if head["sha"] != sha {
        return vec![];
    }
    let (status, conclusion) = match super::s(&head["status"]) {
        "running" => ("in_progress", None),
        "created" | "waiting_for_resource" | "preparing" | "pending" | "scheduled" => {
            ("queued", None)
        }
        "success" => ("completed", Some("success")),
        "failed" => ("completed", Some("failure")),
        "canceled" => ("completed", Some("cancelled")),
        "skipped" => ("completed", Some("skipped")),
        "manual" => ("action_required", None),
        _ => return vec![],
    };
    vec![ForgeCheck {
        name: "pipeline".to_owned(),
        status: status.to_owned(),
        conclusion: conclusion.map(str::to_owned),
        url: None,
        source: Some(super::optional(&head["source"])),
        app_name: None,
    }]
}

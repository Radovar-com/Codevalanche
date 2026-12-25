use codevalanche_github::activity::{self, HttpRequest, HttpResponse, HttpTransport};
use codevalanche_github::{GithubError, Result};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

struct Loopback(SocketAddr);

impl HttpTransport for Loopback {
    fn get(&mut self, request: &HttpRequest) -> Result<HttpResponse> {
        assert!(
            request
                .headers
                .keys()
                .all(|header| !["authorization", "private-token", "cookie"]
                    .contains(&header.as_str()))
        );
        let origin = format!("http://{}", self.0);
        let path = request.url.strip_prefix(&origin).expect("loopback only");
        assert!(path.starts_with('/'));
        let mut socket = TcpStream::connect_timeout(&self.0, Duration::from_secs(2)).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        write!(
            socket,
            "GET {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            self.0
        )
        .unwrap();
        let mut reader = BufReader::new(socket);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let status = line.split_whitespace().nth(1).unwrap().parse().unwrap();
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).unwrap(), 0);
            if line == "\r\n" {
                break;
            }
        }
        let mut body = Vec::new();
        reader.read_to_end(&mut body).unwrap();
        Ok(HttpResponse { status, body })
    }

    fn get_many(&mut self, _: &[HttpRequest]) -> Vec<Result<HttpResponse>> {
        panic!("GitLab Activity should use only the MR list and detail")
    }
}

fn git(root: &Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .current_dir(root)
        .args([
            "-c",
            "user.name=P3-2 Synthetic",
            "-c",
            "user.email=p3-2@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", root.join("empty.gitconfig"))
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap()
}

#[test]
fn p3_2_reads_the_current_gitlab_mr_via_loopback() {
    let parent = std::env::var_os("P3_2_TEST_ROOT").map_or_else(std::env::temp_dir, Into::into);
    let repo = parent.join(format!("p3-2-gitlab-repo-{}", std::process::id()));
    fs::create_dir(&repo).unwrap();
    fs::write(repo.join("empty.gitconfig"), "").unwrap();
    git(&repo, &["init", "-b", "work/p3-2", "--template="]);
    git(
        &repo,
        &["commit", "--allow-empty", "-m", "P3-2 synthetic change"],
    );
    let branch = git(&repo, &["branch", "--show-current"]);
    let sha = git(&repo, &["rev-parse", "HEAD"]);
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    git(
        &repo,
        &[
            "remote",
            "add",
            "origin",
            &format!("{origin}/synthetic/nested/project.git"),
        ],
    );
    let remote = git(&repo, &["remote", "-v"]);
    fs::remove_dir_all(&repo).unwrap();

    let detail = json!({
        "iid": 37, "source_project_id": 81, "target_project_id": 81,
        "source_branch": branch.trim(), "target_branch": "main", "state": "opened",
        "title": "Synthetic MR for P3-2", "author": {"username": "p3-2-author"},
        "draft": true, "sha": sha.trim(), "detailed_merge_status": "conflict",
        "web_url": format!("{origin}/synthetic/nested/project/-/merge_requests/37"),
        "head_pipeline": {"id": 12, "status": "running", "sha": sha.trim(), "source": "merge_request_event"}
    });
    let list = json!([
        {"iid": 1, "source_branch": branch.trim(), "source_project_id": 23, "target_project_id": 81},
        {"iid": 37, "source_branch": branch.trim(), "source_project_id": 81, "target_project_id": 81}
    ]);
    let server = std::thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let query = "?state=opened&scope=all&source_branch=work%2Fp3-2&per_page=20";
        let mut failed = detail.clone();
        failed["head_pipeline"]["status"] = json!("failed");
        for (suffix, status, payload) in [
            (query, "200 OK", list.clone()),
            ("/37", "200 OK", detail),
            (query, "200 OK", list),
            ("/37", "200 OK", failed),
            (query, "200 OK", json!([])),
            (
                query,
                "503 Service Unavailable",
                json!({"message":"synthetic failure"}),
            ),
        ] {
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("loopback fixture did not receive {suffix}: {e}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = String::new();
            {
                let mut reader = BufReader::new(&mut socket);
                reader.read_line(&mut request).unwrap();
                loop {
                    let mut header = String::new();
                    assert_ne!(reader.read_line(&mut header).unwrap(), 0);
                    if header == "\r\n" {
                        break;
                    }
                }
            }
            assert_eq!(request.trim_end(), format!("GET /api/v4/projects/synthetic%2Fnested%2Fproject/merge_requests{suffix} HTTP/1.1"));
            let body = payload.to_string();
            write!(
                socket,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    let state = json!({"initialized": true, "currentBranch": branch.trim(), "headSha": sha.trim()});
    let read = activity::read(&mut Loopback(address), &state, &remote, None);
    assert_eq!(read["available"], true, "{read}");
    assert_eq!(
        read["repository"],
        json!({
            "owner": "synthetic/nested", "repository": "project", "remote": "origin",
            "provider": "gitlab", "forgeOrigin": origin
        })
    );
    let mr = &read["pullRequest"];
    assert_eq!(mr["number"], 37);
    assert_eq!(mr["headSha"], state["headSha"]);
    assert_eq!(mr["headBranch"], state["currentBranch"]);
    assert_eq!(mr["baseBranch"], "main");
    assert_eq!(mr["draft"], true);
    assert_eq!(mr["conflictState"], "conflicting");
    assert_eq!(mr["checks"][0]["status"], "in_progress");
    assert_eq!(mr["checks"][0]["source"], "merge_request_event");

    let failed = activity::read(&mut Loopback(address), &state, &remote, None);
    assert_eq!(failed["pullRequest"]["number"], mr["number"]);
    assert_eq!(failed["pullRequest"]["checks"][0]["conclusion"], "failure");

    let empty = activity::read(&mut Loopback(address), &state, &remote, None);
    assert_eq!(empty["available"], true);
    assert_eq!(empty["pullRequest"], serde_json::Value::Null);

    let unavailable = activity::read(&mut Loopback(address), &state, &remote, None);
    assert_eq!(unavailable["reason"], "gitlab_api_503");
    assert_eq!(unavailable["repository"], read["repository"]);
    assert_eq!(unavailable["pullRequest"], serde_json::Value::Null);
    server.join().unwrap();
}

struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn get(&mut self, _: &HttpRequest) -> Result<HttpResponse> {
        Err(GithubError::payload("unexpected_network"))
    }
    fn get_many(&mut self, _: &[HttpRequest]) -> Vec<Result<HttpResponse>> {
        panic!("unexpected network")
    }
}

#[test]
fn p3_2_does_not_infer_gitlab_from_arbitrary_or_credentialed_origins() {
    let state = json!({"initialized": true, "currentBranch": "work/p3-2"});
    for remote in [
        "origin http://gitlab.com/team/project.git (fetch)",
        "origin http://192.0.2.10:3000/team/project.git (fetch)",
        "origin http://user@127.0.0.1:3000/team/project.git (fetch)",
        "origin http://127.0.0.1/team/project.git (fetch)",
        "origin http://127.0.0.1:3000/team/project.git?extra=1 (fetch)",
        "origin http://127.0.0.1:3000/team/project.git (push)",
    ] {
        assert_eq!(
            activity::read(&mut NoNetwork, &state, remote, None)["reason"],
            "github_remote_not_found",
            "{remote}"
        );
    }
}

const GITLAB_REMOTE: &str = "origin\thttp://127.0.0.1:49152/synthetic/nested/project.git (fetch)";
const GITLAB_LIST: &str = concat!(
    "http://127.0.0.1:49152/api/v4/projects/synthetic%2Fnested%2Fproject/merge_requests",
    "?state=opened&scope=all&source_branch=work%2Fp3-2&per_page=20"
);

struct ActivityReplies<'a>(VecDeque<(&'a str, Value)>);

impl HttpTransport for ActivityReplies<'_> {
    fn get(&mut self, request: &HttpRequest) -> Result<HttpResponse> {
        let (url, body) = self.0.pop_front().expect("unexpected Activity read");
        assert_eq!(request.url, url);
        Ok(HttpResponse {
            status: 200,
            body: serde_json::to_vec(&body).unwrap(),
        })
    }

    fn get_many(&mut self, requests: &[HttpRequest]) -> Vec<Result<HttpResponse>> {
        requests.iter().map(|request| self.get(request)).collect()
    }
}

#[test]
fn p3_2_review_distinguishes_an_incomplete_mr_row_from_an_empty_list() {
    let state = json!({"initialized": true, "currentBranch": "work/p3-2"});
    let candidate = json!({"iid": 37, "source_project_id": 81, "target_project_id": 81});
    let mut numeric = candidate.clone();
    numeric["source_branch"] = json!(123);
    let mut blank = candidate.clone();
    blank["source_branch"] = json!("");
    let mut replies = ActivityReplies(VecDeque::from([
        (GITLAB_LIST, json!([candidate])),
        (GITLAB_LIST, json!([numeric])),
        (GITLAB_LIST, json!([blank])),
        (GITLAB_LIST, json!([])),
    ]));
    for _ in 0..3 {
        let read = activity::read(&mut replies, &state, GITLAB_REMOTE, None);
        assert_eq!(read["available"], false, "{read}");
        assert_eq!(read["reason"], "gitlab_api_invalid_response");
        assert_eq!(read["repository"]["provider"], "gitlab");
        assert!(read["pullRequest"].is_null());
    }
    let empty = activity::read(&mut replies, &state, GITLAB_REMOTE, None);
    assert_eq!(empty["available"], true, "{empty}");
    assert!(empty["reason"].is_null());
    assert!(empty["pullRequest"].is_null());
    assert!(replies.0.is_empty());
}

#[test]
fn p3_2_review_preserves_github_in_mixed_repos_until_gitlab_upstream_is_explicit() {
    let remotes =
        format!("{GITLAB_REMOTE}\nmirror\thttps://github.com/synthetic/project.git (fetch)");
    let github_responses = || {
        [
        (
            "https://api.github.com/repos/synthetic/project/pulls?state=open&head=synthetic%3Awork%2Fp3-2&per_page=1",
            json!([{"number": 41}]),
        ),
        (
            "https://api.github.com/repos/synthetic/project/pulls/41",
            json!({"number": 41, "title": "Existing GitHub PR", "state": "open", "head": {"sha": "c0ffee"}}),
        ),
        ("https://api.github.com/repos/synthetic/project/commits/c0ffee/check-runs?per_page=100", json!({"check_runs": []})),
        ("https://api.github.com/repos/synthetic/project/issues/41/comments?per_page=100", json!([])),
        ("https://api.github.com/repos/synthetic/project/pulls/41/comments?per_page=100", json!([])),
    ]
    };
    for upstream in [None, Some("mirror/work/p3-2")] {
        let state =
            json!({"initialized": true, "currentBranch": "work/p3-2", "upstream": upstream});
        let mut replies = ActivityReplies(github_responses().into());
        let read = activity::read(&mut replies, &state, &remotes, None);
        assert_eq!(read["repository"]["remote"], "mirror");
        assert_eq!(read["pullRequest"]["title"], "Existing GitHub PR");
        assert_eq!(read["pullRequest"]["number"], 41);
        assert!(replies.0.is_empty());
    }

    let state =
        json!({"initialized": true, "currentBranch": "work/p3-2", "upstream": "origin/work/p3-2"});
    let mut replies = ActivityReplies(VecDeque::from([
        (
            GITLAB_LIST,
            json!([{"iid": 37, "source_branch": "work/p3-2", "source_project_id": 81, "target_project_id": 81}]),
        ),
        (
            "http://127.0.0.1:49152/api/v4/projects/synthetic%2Fnested%2Fproject/merge_requests/37",
            json!({"iid": 37, "source_branch": "work/p3-2", "target_branch": "main", "source_project_id": 81,
                "target_project_id": 81, "title": "Tracked GitLab MR", "state": "opened", "sha": "c0ffee"}),
        ),
    ]));
    let read = activity::read(&mut replies, &state, &remotes, None);
    assert_eq!(read["repository"]["remote"], "origin");
    assert_eq!(read["repository"]["provider"], "gitlab");
    assert_eq!(read["pullRequest"]["title"], "Tracked GitLab MR");
    assert!(replies.0.is_empty());
}

/// A build with many jobs fills more than one page, and GitHub lists the oldest comments first.
#[test]
fn a_failed_check_and_the_newest_comments_are_read_from_the_later_pages() {
    let state = json!({"initialized": true, "currentBranch": "work"});
    let base = "https://api.github.com/repos/synthetic/project";
    let check = |i: usize, conclusion: &str| json!({"name": format!("job {i}"), "status": "completed", "conclusion": conclusion});
    let said = |i: usize| json!({"id": i, "body": format!("comment {i}"), "created_at": format!("2026-12-01T00:{:02}:{:02}Z", i / 60, i % 60)});
    let checks = |of: std::ops::Range<usize>, conclusion: &str| json!({"check_runs": of.map(|i| check(i, conclusion)).collect::<Vec<_>>()});
    let urls = ["commits/c0ffee/check-runs", "issues/41/comments", "pulls/41/comments"].map(|list| format!("{base}/{list}?per_page=100"));
    let next = [0, 1].map(|list| format!("{}&page=2", urls[list]));
    let (list, detail) = (format!("{base}/pulls?state=open&head=synthetic%3Awork&per_page=1"), format!("{base}/pulls/41"));
    let mut replies = ActivityReplies(VecDeque::from([
        (list.as_str(), json!([{"number": 41}])),
        (&detail, json!({"number": 41, "state": "open", "head": {"sha": "c0ffee"}})),
        (&urls[0], checks(1..101, "success")),
        (&urls[1], (1..101).map(said).collect()),
        (&urls[2], json!([])),
        (&next[0], checks(101..102, "failure")),
        (&next[1], json!([said(101)])),
    ]));
    let read = activity::read(&mut replies, &state, "origin\thttps://github.com/synthetic/project.git (fetch)", None);
    let request = &read["pullRequest"];
    assert_eq!(request["checks"].as_array().unwrap().last().unwrap()["conclusion"], "failure", "{}", read["reason"]);
    assert_eq!(request["comments"].as_array().unwrap().last().unwrap()["body"], "comment 101");
    assert!(replies.0.is_empty());
}

/// The pane waits 8 s for all its reads together: a later page that does not
/// come must not take away the pull request that was already read.
#[test]
fn a_later_page_of_comments_that_cannot_be_read_does_not_hide_the_pull_request() {
    struct LaterPageFails<'a>(ActivityReplies<'a>);
    impl HttpTransport for LaterPageFails<'_> {
        fn get(&mut self, request: &HttpRequest) -> Result<HttpResponse> {
            if request.url.ends_with("&page=2") {
                return Err(GithubError::new("remote_api_failed", "deadline"));
            }
            self.0.get(request)
        }
        fn get_many(&mut self, requests: &[HttpRequest]) -> Vec<Result<HttpResponse>> {
            requests.iter().map(|request| self.get(request)).collect()
        }
    }
    let state = json!({"initialized": true, "currentBranch": "work"});
    let base = "https://api.github.com/repos/synthetic/project";
    let urls = ["commits/c0ffee/check-runs", "issues/41/comments", "pulls/41/comments"].map(|list| format!("{base}/{list}?per_page=100"));
    let (list, detail) = (format!("{base}/pulls?state=open&head=synthetic%3Awork&per_page=1"), format!("{base}/pulls/41"));
    let said: Vec<Value> = (1..101).map(|i| json!({"id": i, "body": format!("comment {i}"), "created_at": "2026-12-01T00:00:00Z"})).collect();
    let mut replies = LaterPageFails(ActivityReplies(VecDeque::from([
        (list.as_str(), json!([{"number": 41}])),
        (&detail, json!({"number": 41, "state": "open", "head": {"sha": "c0ffee"}})),
        (&urls[0], json!({"check_runs": [{"name": "job", "status": "completed", "conclusion": "failure"}]})),
        (&urls[1], json!(said)),
        (&urls[2], json!([])),
    ])));
    let read = activity::read(&mut replies, &state, "origin\thttps://github.com/synthetic/project.git (fetch)", None);
    assert_eq!(read["available"], true, "{}", read["reason"]);
    let request = &read["pullRequest"];
    assert_eq!(request["checks"][0]["conclusion"], "failure");
    assert_eq!(request["comments"].as_array().unwrap().len(), 100);
    assert_eq!(request["reviewCommentsIncomplete"], true);
}

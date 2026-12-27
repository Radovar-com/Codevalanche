use super::*;
pub(crate) const PR_TITLE_UTF16: usize = 256;
pub(crate) const PR_BODY_UTF16: usize = 20000;
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(whitespace)
}
fn whitespace(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
pub(crate) fn issue_shortcut(input: &str) -> bool {
    input.strip_prefix("/issue ").is_some_and(|digits| {
        let digits = digits.trim_end_matches(whitespace);
        !digits.is_empty()
            && digits.len() <= 10
            && digits.as_bytes()[0] != b'0'
            && digits.bytes().all(|b| b.is_ascii_digit())
    })
}
fn length(s: &str) -> usize {
    s.encode_utf16().count()
}
pub(crate) fn text(v: &Value, min: usize, max: usize) -> bool {
    v.as_str().is_some_and(|s| (min..=max).contains(&length(s)))
}
pub(crate) fn strict(v: &Value, keys: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.keys().all(|k| keys.contains(&k.as_str())))
}
/// f30: `{"action":"review","event":"approve"|"request_changes"|"comment","body"?}`.
pub(crate) fn review_body(v: &Value) -> bool {
    strict(v, &["action", "event", "body"])
        && v["action"] == "review"
        && matches!(v["event"].as_str(), Some("approve" | "request_changes" | "comment"))
        && v.get("body").is_none_or(|b| text(b, 0, PR_BODY_UTF16))
}
/// f30b: `{"action":"merge","method":"merge"|"squash"|"rebase","headSha"}`: the commit the person was looking at.
pub(crate) fn merge_body(v: &Value) -> bool {
    strict(v, &["action", "method", "headSha"]) && v["action"] == "merge" && matches!(v["method"].as_str(), Some("merge" | "squash" | "rebase"))
        && text(&v["headSha"], 40, 40)
}
/// f30b: `{"action":"line_comment","path","line","commitId","body"}`: one inline comment.
pub(crate) fn line_comment_body(v: &Value) -> bool {
    strict(v, &["action", "path", "line", "commitId", "body"]) && v["action"] == "line_comment"
        && text(&v["path"], 1, 1024) && v["line"].as_u64().is_some_and(|l| (1..=9_999_999).contains(&l))
        && text(&v["commitId"], 40, 40) && text(&v["body"], 1, PR_BODY_UTF16)
}
pub(crate) fn watch_body(v: &Value) -> bool {
    match v["action"].as_str().unwrap_or("") {
        "start" | "stop" | "tick" => strict(v, &["action"]),
        "review_fix" => strict(v, &["action", "fixKey", "conversationId", "headSha", "headRefName", "url"])
            && text(&v["fixKey"], 1, 1000) && text(&v["conversationId"], 1, 96)
            && text(&v["headSha"], 40, 40) && text(&v["headRefName"], 1, 1024) && text(&v["url"], 1, 2048),
        "set_conversation" => {
            strict(v, &["action", "conversationId"]) && text(&v["conversationId"], 1, 96)
        }
        "acknowledge_fix" => {
            strict(v, &["action", "fixKey", "runId"])
                && text(&v["fixKey"], 1, 1000)
                && v.get("runId")
                    .is_none_or(|v| v.is_null() || text(v, 0, 200))
        }
        _ => false,
    }
}
pub(crate) fn task_body(v: &Value) -> bool {
    if !text(&v["input"], 1, 2048) {
        return false;
    }
    if v["action"] == "read" {
        strict(v, &["action", "input"])
    } else {
        v["action"] == "comment"
            && strict(v, &["action", "input", "body", "confirmed"])
            && v["confirmed"] == true
            && v["body"]
                .as_str()
                .is_some_and(|s| !trim(s).is_empty() && length(trim(s)) <= 20000)
    }
}
pub(crate) fn create_body(v: &Value) -> bool {
    strict(v, &["title", "body", "base", "draft", "lifecycle"])
        && text(&v["title"], 0, PR_TITLE_UTF16)
        && v.get("body").is_none_or(|v| text(v, 0, PR_BODY_UTF16))
        && v.get("base").is_none_or(|v| text(v, 0, 255))
        && v.get("draft").is_none_or(Value::is_boolean)
        && v.get("lifecycle").is_none_or(|l| {
            strict(
                l,
                &[
                    "branchMode",
                    "branchName",
                    "commitMessage",
                    "statusToken",
                    "applyPrefix",
                ],
            ) && matches!(l["branchMode"].as_str(), Some("create" | "attach"))
                && text(&l["branchName"], 1, 255)
                && text(&l["commitMessage"], 1, 4096)
                && text(&l["statusToken"], 1, 512)
                && l.get("applyPrefix").is_none_or(Value::is_boolean)
        })
}
pub(crate) fn generate_body(v: &Value) -> bool {
    strict(v, &["generate", "base", "head", "modelId"])
        && v["generate"] == "description"
        && v.get("base").is_none_or(|v| text(v, 0, 255))
        && v.get("head").is_none_or(|v| text(v, 0, 255))
        && v.get("modelId").is_none_or(|v| text(v, 0, 200))
}
pub(crate) fn state(raw: Option<&str>) -> Result<&str, GithubError> {
    match raw {
        None | Some("") => Ok("open"),
        Some(s @ ("open" | "closed" | "merged" | "all")) => Ok(s),
        Some(s) => Err(GithubError::request(format!(
            "state must be open, closed, merged or all; received {}",
            json!(s)
        ))),
    }
}
pub(crate) fn limit(raw: Option<&str>) -> Result<u64, GithubError> {
    let Some(s) = raw.filter(|s| !s.is_empty()) else {
        return Ok(30);
    };
    if !digits(s, 4) {
        return Err(GithubError::request(format!(
            "limit must be a positive integer; received {}",
            json!(s)
        )));
    }
    let n = s.parse::<u64>().unwrap();
    if n > 100 {
        Err(GithubError::request("limit must be at most 100"))
    } else {
        Ok(n)
    }
}
fn digits(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.as_bytes()[0] != b'0'
        && s.bytes().all(|b| b.is_ascii_digit())
}
pub(crate) fn number(raw: Option<&str>) -> Result<u64, GithubError> {
    raw.filter(|s| digits(s, 10))
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| {
            GithubError::request(format!(
                "a pull request number must be a positive integer; received {}",
                json!(raw)
            ))
        })
}
/// `readIdentity` of the files route: exactly one `headSha` and one `baseSha`,
/// each a full object ID, and no other query parameter.
pub(crate) fn file_identity(url: &str) -> Result<(String, String), GithubError> {
    let pairs: Vec<(String, String)> = url::Url::parse(url)
        .map(|parsed| parsed.query_pairs().into_owned().collect())
        .unwrap_or_default();
    if pairs.iter().any(|(key, _)| key != "headSha" && key != "baseSha") {
        return Err(GithubError::request(
            "Only headSha and baseSha query parameters are accepted.",
        ));
    }
    let all = |name: &str| pairs.iter().filter(|(key, _)| key == name).count();
    if all("headSha") != 1 || all("baseSha") != 1 {
        return Err(GithubError::request(
            "Exactly one headSha and one baseSha are required.",
        ));
    }
    let value = |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .and_then(|(_, value)| codevalanche_github::model::normalize_oid(&json!(value)))
    };
    match (value("headSha"), value("baseSha")) {
        (Some(head), Some(base)) => Ok((head, base)),
        _ => Err(GithubError::request(
            "headSha and baseSha must each be a full 40 or 64 character hexadecimal object ID.",
        )),
    }
}
pub(crate) fn unknown(e: codevalanche_workspace_web_core::ProjectsError) -> GithubError {
    GithubError::new("pull_request_unavailable", e.message)
}
pub(crate) fn refusal(e: &GithubError) -> Response {
    let(status,message)=match e.code.as_str(){
 "provider_unauthenticated"=>(409,"Codevalanche is not signed in to GitHub. Run `gh auth login`, then reload pull requests."),
 "repository_not_on_forge"=>(409,"This workspace has no GitHub remote, so it has no pull requests to show."),
 "provider_unavailable"=>(503,"The GitHub CLI (gh) could not be run. Install it, or open pull requests on the web."),
 "provider_failed"=>(502,"GitHub refused the request. Pull requests were not read."),
 "payload_invalid"=>(502,"The GitHub CLI returned something Codevalanche will not interpret. Pull requests were not read."),
 "pull_request_not_found"=>(404,"That pull request does not exist in this repository."),
 "pull_request_template_unreadable"=>(409,"pull_request_template_unreadable"),
 "request_invalid"=>(400,"The pull request request was malformed."),
 "snapshot_changed"=>(409,"The pull request changed. Reload its statistics."),
 _=>(500,"Codevalanche could not read pull requests for this workspace.")};
    Response::json(
        status,
        json!({"ok":false,"code":if status==500{"pull_request_unavailable"}else{&e.code},"error":message,"detail":if e.detail.is_empty(){Value::Null}else{json!(e.detail)}}),
    )
}
/// Pure route boundary exposed for the actual TypeScript differential corpus.
pub fn route_contract(input: &Value) -> Value {
    let raw = input["raw"].as_str();
    let result = match input["op"].as_str().unwrap_or("") {
        "state" => state(raw).map(|s| json!(s)),
        "limit" => limit(raw).map(|n| json!(n)),
        "number" => number(raw).map(|n| json!(n)),
        "watchBody" => Ok(json!(watch_body(&input["body"]))),
        "taskBody" => Ok(json!(task_body(&input["body"]))),
        "createBody" => Ok(json!(create_body(&input["body"]))),
        _ => Err(GithubError::request("unknown_operation")),
    };
    match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(e) => json!({"ok":false,"code":e.code,"detail":e.detail}),
    }
}

#[cfg(test)]
mod f30b_body_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn merge_and_line_comment_bodies_are_exact() {
        let sha = "a".repeat(40);
        assert!(merge_body(&json!({"action":"merge","method":"squash","headSha":sha})));
        assert!(!merge_body(&json!({"action":"merge","method":"squash"})), "a merge says which commit was on screen");
        assert!(!merge_body(&json!({"action":"merge","method":"fast-forward","headSha":sha})));
        assert!(!merge_body(&json!({"action":"merge","method":"merge","headSha":sha,"admin":true})));
        assert!(line_comment_body(&json!({"action":"line_comment","path":"a.js","line":3,"commitId":sha,"body":"x"})));
        assert!(!line_comment_body(&json!({"action":"line_comment","path":"a.js","line":0,"commitId":sha,"body":"x"})));
        assert!(!line_comment_body(&json!({"action":"line_comment","path":"a.js","line":3,"commitId":"short","body":"x"})));
        assert!(!line_comment_body(&json!({"action":"line_comment","path":"a.js","line":3,"commitId":sha,"body":"x","side":"LEFT"})));
        assert!(!review_body(&json!({"action":"merge","method":"merge"})), "a merge is never read as a review");
    }
}

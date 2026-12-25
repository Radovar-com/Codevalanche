//! f30: approve, request changes or comment on a pull request from the app,
//! as `gh pr review`. Approve may carry a note; the other two need words.
use codevalanche_github::model::review_args;

fn args(number: u64, event: &str, body: &str) -> Result<Vec<String>, String> {
    review_args(number, event, body).map_err(|e| format!("{}:{}", e.code, e.detail))
}

#[test]
fn each_review_decision_becomes_the_matching_gh_review() {
    assert_eq!(args(7, "approve", "  ").unwrap(), ["pr", "review", "7", "--approve"]);
    assert_eq!(args(7, "approve", "LGTM").unwrap(), ["pr", "review", "7", "--approve", "--body", "LGTM"]);
    assert_eq!(
        args(7, "request_changes", " Please add a test ").unwrap(),
        ["pr", "review", "7", "--request-changes", "--body", "Please add a test"]
    );
    assert_eq!(args(7, "comment", "Looks close").unwrap(), ["pr", "review", "7", "--comment", "--body", "Looks close"]);
}

#[test]
fn a_review_without_words_where_words_are_needed_is_refused() {
    for (event, body) in [("request_changes", ""), ("comment", "   "), ("merge", "x"), ("approve", "a\0b")] {
        assert_eq!(args(7, event, body).unwrap_err(), "request_invalid:pull_request_review_invalid", "{event}");
    }
    assert_eq!(args(0, "approve", "").unwrap_err(), "request_invalid:pull_request_review_invalid");
}

/// f30: the review the app builds is one the gh guard lets through (before, every
/// review was refused as `gh_pr_verb_blocked:review`), and nothing wider is.
#[test]
fn the_built_reviews_pass_the_gh_guard_and_nothing_wider_does() {
    use codevalanche_github::args::assert_allowed;
    for (event, body) in [("approve", ""), ("approve", "LGTM"), ("request_changes", "Add a test"), ("comment", "Close")] {
        let built = review_args(7, event, body).unwrap();
        assert!(assert_allowed(&built, None).is_ok(), "{built:?}");
    }
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    for wider in [
        s(&["pr", "review", "7", "--request-changes"]),
        s(&["pr", "review", "7", "--comment", "--body", " "]),
        s(&["pr", "review", "x", "--approve"]),
        s(&["pr", "review", "7", "--approve", "--repo", "a/b"]),
        s(&["pr", "review", "7", "--dismiss"]),
    ] {
        assert!(assert_allowed(&wider, None).is_err(), "{wider:?}");
    }
}

/// f30b: Merge #N and an inline comment on a changed line, from the app.
#[test]
fn merge_and_one_line_comment_pass_the_gh_guard_and_nothing_wider_does() {
    use codevalanche_github::args::{assert_allowed, line_comment_args};
    use codevalanche_github::watch::watch_merge_args;
    use serde_json::json;
    let sha = "a".repeat(40);
    for method in ["merge", "squash", "rebase"] {
        let merge: Vec<String> = serde_json::from_value(watch_merge_args(&json!(7), method, &sha)).unwrap();
        assert_eq!(merge[4..], ["--match-head-commit".to_owned(), sha.clone()], "GitHub merges only the commit that was read");
        assert!(assert_allowed(&merge, None).is_ok(), "{merge:?}");
        assert!(assert_allowed(&merge[..4], None).is_err(), "a merge of whatever is there now");
        let unread: Vec<String> = serde_json::from_value(watch_merge_args(&json!(7), method, "")).unwrap();
        assert!(assert_allowed(&unread, None).is_err());
    }
    let built = line_comment_args(7, "src/calc.js", 3, &sha, "Use a const here").unwrap();
    assert_eq!(built[3], "repos/{owner}/{repo}/pulls/7/comments");
    assert_eq!(&built[4..], ["-f", "body=Use a const here", "-f", "path=src/calc.js", "-F", "line=3", "-f", "side=RIGHT", "-f", &format!("commit_id={sha}")]);
    assert!(assert_allowed(&built, None).is_ok());
    for (path, line, commit, body) in [("../x", 3, sha.as_str(), "b"), ("/abs", 3, sha.as_str(), "b"), ("a", 0, sha.as_str(), "b"), ("a", 3, "zz", "b"), ("a", 3, sha.as_str(), "  ")] {
        assert!(line_comment_args(7, path, line, commit, body).is_err(), "{path} {line} {commit}");
    }
    let mut wider = built.clone();
    wider[9] = "line=@/etc/passwd".into();
    assert!(assert_allowed(&wider, None).is_err());
    let mut wider = built.clone();
    wider[3] = "repos/{owner}/{repo}/pulls/7/reviews".into();
    assert!(assert_allowed(&wider, None).is_err());
    let mut wider = built.clone();
    wider.extend(["-f".into(), "x=y".into()]);
    assert!(assert_allowed(&wider, None).is_err());
}

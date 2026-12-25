use crate::{
    model::{LIST_FIELDS, VIEW_FIELDS},
    source::{matches, valid_repository},
    task::{TASK_FIELDS, TASK_PR_FIELDS},
};
use crate::{GithubError, Result};
use std::collections::HashSet;

pub(crate) const PR_ADOPTION_FIELDS: &str = "url,headRefName,baseRefName,isCrossRepository";
pub(crate) const PR_ADOPTION_LIMIT: usize = 5;

fn binding(actual: &str, expected: Option<&str>) -> Result<()> {
    if expected.is_some_and(|e| !e.eq_ignore_ascii_case(actual)) {
        Err(GithubError::request(format!(
            "gh_repository_binding_mismatch:{actual}"
        )))
    } else {
        Ok(())
    }
}
fn valid_ref(s: &str) -> bool {
    !s.starts_with(['-', '.']) && matches(r"^[A-Za-z0-9._/-]{1,255}$", s)
}
fn number(s: &str) -> bool {
    matches(r"^[1-9][0-9]{0,9}$", s)
}
pub const FILES_MAX_PAGES: u64 = 30;
pub const COMMENTS_MAX_PAGES: u64 = 10;
/// `buildCodevalancheGhPullRequestFilesArgs`: the contextual PR-files read, with
/// `{owner}/{repo}` left for `gh` to fill from the bound repository.
pub fn files_args(number: u64, page: u64) -> Result<Vec<String>> {
    if number == 0 || number > 9_999_999_999 || page < 1 || page > FILES_MAX_PAGES {
        return Err(GithubError::request(
            "PR number or file page is outside the bounded read shape",
        ));
    }
    Ok(vec![
        "api".into(),
        "--method".into(),
        "GET".into(),
        format!("repos/{{owner}}/{{repo}}/pulls/{number}/files?per_page=100&page={page}"),
    ])
}
/// f30 (pas 2, lot 3): the PR panel's comment read, the same two lists Activity
/// reads for its branch (`issues/N/comments`, `pulls/N/comments`), page by page, with
/// `{owner}/{repo}` left for `gh` to fill from the bound repository.
pub fn comments_args(number: u64, review: bool, page: u64) -> Result<Vec<String>> {
    if number == 0 || number > 9_999_999_999 || page < 1 || page > COMMENTS_MAX_PAGES {
        return Err(GithubError::request(
            "PR number is outside the bounded read shape",
        ));
    }
    let list = if review { "pulls" } else { "issues" };
    Ok(vec![
        "api".into(),
        "--method".into(),
        "GET".into(),
        format!("repos/{{owner}}/{{repo}}/{list}/{number}/comments?per_page=100&page={page}"),
    ])
}
/// f30b: a path inside the repository as GitHub names it: relative, no `.`/`..`
/// part, nothing a shell or `gh -f` could read as something else.
fn line_comment_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= 1024 && !path.starts_with('/') && !path.contains(['\\', '\n', '\r', '\0'])
        && path.split('/').all(|p| !p.is_empty() && p != "." && p != "..")
}
fn line_comment_text(body: &str) -> bool {
    !crate::error::js_trim(body).is_empty() && crate::error::utf16_len(body) <= 20000 && !body.contains('\0')
}
/// f30b: one inline review comment on the new side of a changed
/// line of a pull request, at the commit the person was looking at.
pub fn line_comment_args(number: u64, path: &str, line: u64, commit: &str, body: &str) -> Result<Vec<String>> {
    if number == 0 || number > 9_999_999_999 || line == 0 || line > 9_999_999 || !line_comment_path(path)
        || !matches(r"^[a-f0-9]{40}$", commit) || !line_comment_text(body) {
        return Err(GithubError::request("pull_request_line_comment_invalid"));
    }
    Ok(vec![
        "api".into(), "--method".into(), "POST".into(), format!("repos/{{owner}}/{{repo}}/pulls/{number}/comments"),
        "-f".into(), format!("body={body}"), "-f".into(), format!("path={path}"), "-F".into(), format!("line={line}"),
        "-f".into(), "side=RIGHT".into(), "-f".into(), format!("commit_id={commit}"),
    ])
}
pub fn assert_allowed(args: &[String], repository: Option<&str>) -> Result<()> {
    let a = |i: usize| args.get(i).map(String::as_str).unwrap_or("");
    let task_view =
        matches!(a(0), "issue" | "pr") && a(1) == "view" && args.iter().any(|s| s == "--repo");
    let comment = matches!(a(0), "issue" | "pr") && a(1) == "comment";
    if task_view || comment {
        let expected = if a(0) == "pr" {
            TASK_PR_FIELDS
        } else {
            TASK_FIELDS
        };
        if args.len() != 7
            || !number(a(2))
            || a(3) != "--repo"
            || !valid_repository(a(4))
            || repository.is_some_and(|r| !r.eq_ignore_ascii_case(a(4)))
            || if task_view {
                a(5) != "--json" || a(6) != expected
            } else {
                a(5) != "--body"
                    || crate::error::js_trim(a(6)).is_empty()
                    || crate::error::utf16_len(a(6)) > 20000
                    || a(6).contains('\0')
            }
        {
            return Err(GithubError::request("github_task_args_invalid"));
        }
        return Ok(());
    }
    if a(0) == "api" && a(1) == "--method" && a(2) == "POST" {
        // f30b: exactly the shape `line_comment_args` builds, nothing wider.
        let value = |i: usize, key: &str| a(i).strip_prefix(key).map(str::to_owned);
        let ok = args.len() == 14
            && matches(r"^repos/\{owner\}/\{repo\}/pulls/[1-9][0-9]{0,9}/comments$", a(3))
            && a(4) == "-f" && a(6) == "-f" && a(8) == "-F" && a(10) == "-f" && a(11) == "side=RIGHT" && a(12) == "-f"
            && value(5, "body=").is_some_and(|b| line_comment_text(&b))
            && value(7, "path=").is_some_and(|p| line_comment_path(&p))
            && value(9, "line=").is_some_and(|l| matches(r"^[1-9][0-9]{0,6}$", &l))
            && value(13, "commit_id=").is_some_and(|c| matches(r"^[a-f0-9]{40}$", &c));
        return if ok { Ok(()) } else { Err(GithubError::request("gh_api_operation_blocked")) };
    }
    if a(0) == "api" && a(1) == "--method" {
        // The PR adapter's contextual PR-files and PR-comments shapes: the
        // placeholders are literal, the page is 1 to 30, and nothing else is admitted.
        return if args.len() == 4
            && a(2) == "GET"
            && (matches(
                r"^repos/\{owner\}/\{repo\}/pulls/[1-9][0-9]{0,9}/files\?per_page=100&page=(?:[1-9]|[12][0-9]|30)$",
                a(3),
            ) || matches(
                r"^repos/\{owner\}/\{repo\}/(?:issues|pulls)/[1-9][0-9]{0,9}/comments\?per_page=100&page=(?:[1-9]|10)$",
                a(3),
            )) {
            Ok(())
        } else {
            Err(GithubError::request("gh_api_operation_blocked"))
        };
    }
    if a(0) == "api" {
        let review = regex::Regex::new(
            r"^repos/([^/]+/[^/]+)/pulls/([1-9][0-9]{0,9})/comments\?per_page=31$",
        )
        .unwrap();
        if let Some(c) = review.captures(a(1)) {
            if args.len() == 4
                && a(2) == "--method"
                && a(3) == "GET"
                && valid_repository(&c[1])
                && repository.is_none_or(|r| r.eq_ignore_ascii_case(&c[1]))
            {
                return Ok(());
            }
        }
        let file =
            regex::Regex::new(r"^repos/([^/]+/[^/]+)/contents/([^?]+)(?:\?ref=([a-f0-9]{40}))?$")
                .unwrap();
        if let Some(c) = file.captures(a(1)) {
            if args.len() == 4
                && a(2) == "--method"
                && a(3) == "GET"
                && valid_repository(&c[1])
                && repository.is_none_or(|r| r.eq_ignore_ascii_case(&c[1]))
                && matches(r"^[A-Za-z0-9_.@%/-]+$", &c[2])
                && c[2]
                    .split('/')
                    .all(|p| !p.is_empty() && p != "." && p != ".." && !matches(r"(?i)%2[ef]", p))
            {
                return Ok(());
            }
        }
        return Err(GithubError::request("github_task_args_invalid"));
    }
    if args.len() < 2 {
        return Err(GithubError::request("gh_args_too_short"));
    }
    if a(0) == "auth" {
        return if args == ["auth", "status", "--hostname", "github.com"] {
            Ok(())
        } else {
            Err(GithubError::request("gh_auth_operation_blocked"))
        };
    }
    if a(0) == "repo" {
        if args.len() != 5
            || a(1) != "view"
            || !valid_repository(a(2))
            || a(3) != "--json"
            || a(4) != "defaultBranchRef,isPrivate,nameWithOwner,url"
        {
            return Err(GithubError::request("gh_repo_operation_blocked"));
        }
        return binding(a(2), repository);
    }
    if a(0) != "pr" {
        return Err(GithubError::request(format!(
            "gh_command_blocked:{}",
            if args.is_empty() { "undefined" } else { a(0) }
        )));
    }
    let verb = a(1);
    if !matches!(verb, "list" | "view" | "create" | "merge" | "review") {
        return Err(GithubError::request(format!("gh_pr_verb_blocked:{verb}")));
    }
    if verb == "list" && a(2) == "--json" && a(3) == PR_ADOPTION_FIELDS {
        let optional_base_allowed =
            args.len() == 12 || (args.len() == 14 && a(12) == "--base" && valid_ref(a(13)));
        if a(4) != "--repo"
            || !valid_repository(a(5))
            || a(6) != "--head"
            || !valid_ref(a(7))
            || a(8) != "--state"
            || a(9) != "open"
            || a(10) != "--limit"
            || a(11) != PR_ADOPTION_LIMIT.to_string()
            || !optional_base_allowed
        {
            return Err(GithubError::request("gh_pr_adoption_lookup_shape_blocked"));
        }
        return binding(a(5), repository);
    }
    if verb == "create" {
        let mut seen = HashSet::new();
        let mut repo = None;
        let mut head = false;
        let mut index = 2;
        while index < args.len() {
            let flag = a(index);
            if flag == "--draft" {
                if !seen.insert(flag) {
                    return Err(GithubError::request("gh_option_duplicate:--draft"));
                }
                index += 1;
                continue;
            }
            if index + 1 >= args.len() {
                return Err(GithubError::request(format!(
                    "gh_option_value_missing:{flag}"
                )));
            }
            let value = a(index + 1);
            let invalid = match flag {
                "--title" => {
                    seen.contains(flag)
                        || crate::error::js_trim(value).is_empty()
                        || crate::error::utf16_len(value) > 256
                        || value.contains('\0')
                }
                "--body" => {
                    seen.contains(flag)
                        || crate::error::utf16_len(value) > 20000
                        || value.contains('\0')
                }
                "--base" => seen.contains(flag) || !valid_ref(value),
                "--repo" => repo.is_some() || !valid_repository(value),
                "--head" => head || !valid_ref(value),
                _ => {
                    return Err(GithubError::request(format!(
                        "gh_option_blocked:{}",
                        flag.to_lowercase()
                    )))
                }
            };
            if invalid {
                return Err(GithubError::request(match flag {
                    "--title" => "gh_pr_title_invalid".into(),
                    "--body" => "gh_pr_body_invalid".into(),
                    "--repo" => "gh_pr_repository_invalid".into(),
                    "--base" => format!("gh_base_ref_invalid:{value}"),
                    _ => format!("gh_head_ref_invalid:{value}"),
                }));
            }
            if flag == "--repo" {
                repo = Some(value)
            }
            if flag == "--head" {
                head = true
            }
            seen.insert(flag);
            index += 2;
        }
        if !seen.contains("--title") || !seen.contains("--body") || repo.is_none() || !head {
            return Err(GithubError::request("gh_pr_create_fields_required"));
        }
        return binding(repo.unwrap(), repository);
    }
    // f30: exactly what `model::review_args` builds -- one pull request, one
    // decision, and the note only when there is one. Nothing else rides along.
    if verb == "review" {
        let body_ok = match args.len() {
            4 => a(3) == "--approve",
            6 => matches!(a(3), "--approve" | "--request-changes" | "--comment") && a(4) == "--body"
                && !crate::error::js_trim(a(5)).is_empty() && crate::error::utf16_len(a(5)) <= 20000 && !a(5).contains('\0'),
            _ => false,
        };
        return if number(a(2)) && body_ok { Ok(()) } else { Err(GithubError::request("gh_pr_review_shape_blocked")) };
    }
    let index = if verb == "view" || verb == "merge" {
        if !number(a(2)) {
            return Err(GithubError::request(format!(
                "gh_pr_number_invalid:{}",
                if a(2).is_empty() { "absent" } else { a(2) }
            )));
        }
        3
    } else {
        2
    };
    if verb == "merge" {
        return if args.len() == 6 && matches!(a(3), "--merge" | "--squash" | "--rebase")
            && a(4) == "--match-head-commit" && matches(r"^[a-f0-9]{40}$", a(5)) {
            Ok(())
        } else {
            Err(GithubError::request("gh_pr_merge_shape_blocked"))
        };
    }
    let mut i = index;
    while i < args.len() {
        let flag = a(i);
        if i + 1 >= args.len() {
            return Err(GithubError::request(format!(
                "gh_option_value_missing:{flag}"
            )));
        }
        let value = a(i + 1);
        let err = match flag {
            "--json" => {
                if value == LIST_FIELDS || value == VIEW_FIELDS {
                    None
                } else {
                    Some("gh_json_field_set_blocked".into())
                }
            }
            "--state" => {
                if matches!(value, "open" | "closed" | "merged" | "all") {
                    None
                } else {
                    Some(format!("gh_state_blocked:{value}"))
                }
            }
            "--head" => {
                if valid_ref(value) {
                    None
                } else {
                    Some(format!("gh_head_ref_invalid:{value}"))
                }
            }
            "--limit" => {
                if matches(r"^[1-9][0-9]{0,3}$", value) {
                    None
                } else {
                    Some(format!("gh_limit_invalid:{value}"))
                }
            }
            _ => Some(format!("gh_option_blocked:{}", flag.to_lowercase())),
        };
        if let Some(e) = err {
            return Err(GithubError::request(e));
        }
        i += 2;
    }
    Ok(())
}

#[cfg(test)]
mod f30_comments_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn f30_the_pr_panel_reads_both_comment_lists_and_nothing_wider() {
        for review in [false, true] {
            let args = comments_args(42, review, 1).unwrap();
            assert!(assert_allowed(&args, None).is_ok(), "{args:?}");
        }
        assert_eq!(
            comments_args(42, true, 10).unwrap()[3],
            "repos/{owner}/{repo}/pulls/42/comments?per_page=100&page=10"
        );
        assert!(comments_args(0, true, 1).is_err());
        assert!(comments_args(42, true, 11).is_err());
        for path in [
            "repos/{owner}/{repo}/pulls/42/comments?per_page=100&page=11",
            "repos/{owner}/{repo}/pulls/42/reviews?per_page=100&page=1",
            "repos/{owner}/{repo}/issues/42/comments?per_page=100&page=1&since=x",
            "repos/other/repo/issues/42/comments?per_page=100&page=1",
        ] {
            let args: Vec<String> = ["api", "--method", "GET", path].map(String::from).into();
            assert!(assert_allowed(&args, None).is_err(), "{path}");
        }
        let review = json!([{"id":7,"user":{"login":"ana"},"body":"Rename this.","path":"src/a.rs","line":12,"html_url":"https://github.com/o/r/pull/42#c7"}]);
        let mapped = crate::activity::comments(&review, "review");
        assert_eq!(
            (&mapped[0]["path"], &mapped[0]["line"], &mapped[0]["body"]),
            (&json!("src/a.rs"), &json!(12), &json!("Rename this."))
        );
    }
}

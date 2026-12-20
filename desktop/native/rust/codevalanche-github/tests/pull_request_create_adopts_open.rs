//! Creating a pull request that is already open answers with that pull request.
use codevalanche_github::client::{GhRequest, GhTransport, GithubClient};
use codevalanche_github::error::CommandResult;
use codevalanche_github::Result;
use serde_json::{json, Value};

struct Gh {
    create_exit: i32,
    open: Value,
    calls: Vec<Vec<String>>,
}

impl GhTransport for Gh {
    fn execute(&mut self, request: GhRequest<'_>) -> Result<CommandResult> {
        self.calls.push(request.args.to_vec());
        Ok(match request.args[1].as_str() {
            "create" if self.create_exit != 0 => CommandResult {
                exit_code: self.create_exit,
                stdout: String::new(),
                stderr: "a pull request for branch \"feature\" into branch \"main\" already exists".into(),
            },
            "create" => CommandResult {
                exit_code: 0,
                stdout: "https://github.com/acme/app/pull/9\n".into(),
                stderr: String::new(),
            },
            "list" => {
                let option = |name| request.args.windows(2).find(|w| w[0] == name);
                let base = option("--base").map(|w| w[1].as_str());
                let limit = option("--limit").unwrap()[1].parse().unwrap();
                let rows: Vec<_> = self.open.as_array().unwrap().iter()
                    .filter(|row| base.is_none_or(|base| row["baseRefName"] == base))
                    .take(limit)
                    .collect();
                CommandResult { exit_code: 0, stdout: json!(rows).to_string(), stderr: String::new() }
            }
            verb => panic!("unexpected gh pr verb: {verb}"),
        })
    }
}

fn row(number: u64, head: &str, base: &str) -> Value {
    json!({"number":number,"title":"t","state":"OPEN","isDraft":false,
        "url":format!("https://github.com/acme/app/pull/{number}"),"author":{"login":"me"},
        "headRefName":head,"baseRefName":base,"isCrossRepository":false,"createdAt":"2026-11-20T10:00:00Z",
        "updatedAt":"2026-11-20T10:00:00Z","labels":[]})
}

fn create(gh: Gh, base: Option<&str>) -> (std::result::Result<String, String>, Vec<Vec<String>>) {
    let cwd = std::env::temp_dir();
    let mut client = GithubClient::new(gh, "acme/app", &cwd, "token").unwrap();
    let result = client
        .create(&json!({"head":"feature","title":"Fix","body":"","base":base,"draft":false}))
        .map_err(|e| e.code.clone());
    (result, client.transport.calls)
}

#[test]
fn a_create_that_meets_the_open_pull_request_answers_with_it() {
    let gh = Gh { create_exit: 1, open: json!([row(7, "feature", "main")]), calls: vec![] };
    let (result, calls) = create(gh, Some("main"));
    assert_eq!(result.unwrap(), "https://github.com/acme/app/pull/7");
    assert_eq!(calls.len(), 2, "one create, one read of the open pull requests");
    assert!(calls[1].windows(2).any(|w| w == ["--head", "feature"]));
    assert!(calls[1].windows(2).any(|w| w == ["--base", "main"]));
    assert!(calls[1].windows(2).any(|w| w == ["--repo", "acme/app"]));
    assert!(calls[1].windows(2).any(|w| w == ["--state", "open"]));
    assert!(codevalanche_github::args::assert_allowed(&calls[1], Some("other/app")).is_err());
}

#[test]
fn a_new_pull_request_is_created_without_reading_the_list() {
    let gh = Gh { create_exit: 0, open: json!([]), calls: vec![] };
    let (result, calls) = create(gh, None);
    assert_eq!(result.unwrap(), "https://github.com/acme/app/pull/9");
    assert_eq!(calls.len(), 1);
}

#[test]
fn a_pull_request_into_another_base_or_none_keeps_the_failure() {
    let other_base = Gh { create_exit: 1, open: json!([row(7, "feature", "release")]), calls: vec![] };
    assert!(create(other_base, Some("main")).0.is_err());
    let none = Gh { create_exit: 1, open: json!([]), calls: vec![] };
    assert!(create(none, Some("main")).0.is_err());
}

#[test]
fn two_open_pull_requests_from_the_branch_are_not_guessed_between() {
    let gh = Gh {
        create_exit: 1,
        open: json!([row(7, "feature", "main"), row(8, "feature", "release")]),
        calls: vec![],
    };
    let (result, calls) = create(gh, None);
    assert_eq!(result.unwrap_err(), "provider_failed");
    assert_eq!(calls.len(), 2);
    assert!(!calls[1].iter().any(|arg| arg == "--base"));
}

#[test]
fn a_matching_branch_in_a_fork_does_not_replace_the_create_error() {
    let mut fork = row(7, "feature", "main");
    fork["isCrossRepository"] = json!(true);
    let gh = Gh { create_exit: 1, open: json!([fork]), calls: vec![] };
    assert_eq!(create(gh, Some("main")).0.unwrap_err(), "provider_failed");
}

#[test]
fn an_unspecified_base_can_adopt_one_same_repository_pull_request() {
    let mut fork = row(7, "feature", "release");
    fork["isCrossRepository"] = json!(true);
    let gh = Gh { create_exit: 1, open: json!([fork, row(8, "feature", "main")]), calls: vec![] };
    let (result, calls) = create(gh, None);
    assert_eq!(result.unwrap(), "https://github.com/acme/app/pull/8");
    assert_eq!(calls.len(), 2);
    assert!(!calls[1].iter().any(|arg| arg == "--base"));
}

#[test]
fn a_full_lookup_page_cannot_prove_a_unique_match() {
    let mut rows = vec![row(7, "feature", "main")];
    for number in 8..12 {
        let mut fork = row(number, "feature", "main");
        fork["isCrossRepository"] = json!(true);
        rows.push(fork);
    }
    let gh = Gh { create_exit: 1, open: json!(rows), calls: vec![] };
    assert_eq!(create(gh, Some("main")).0.unwrap_err(), "provider_failed");
}

#[test]
fn filtering_the_base_before_the_limit_finds_the_same_repository_pull_request() {
    let mut fork = row(7, "feature", "main");
    fork["isCrossRepository"] = json!(true);
    let mut rows = vec![fork];
    for number in 8..12 {
        rows.push(row(number, "feature", &format!("release-{number}")));
    }
    rows.push(row(12, "feature", "main"));
    let gh = Gh { create_exit: 1, open: json!(rows), calls: vec![] };
    assert_eq!(create(gh, Some("main")).0.unwrap(), "https://github.com/acme/app/pull/12");
}

#[test]
fn a_response_without_head_repository_evidence_cannot_be_adopted() {
    let mut candidate = row(7, "feature", "main");
    candidate.as_object_mut().unwrap().remove("isCrossRepository");
    let gh = Gh { create_exit: 1, open: json!([candidate]), calls: vec![] };
    assert_eq!(create(gh, Some("main")).0.unwrap_err(), "provider_failed");
}

#[test]
fn a_response_url_must_name_a_github_pull_request_in_the_bound_repository() {
    for url in [
        "https://github.com/other/app/pull/7",
        "https://example.invalid/acme/app/pull/7",
        "https://github.com/acme/app/issues/7",
    ] {
        let mut candidate = row(7, "feature", "main");
        candidate["url"] = json!(url);
        let gh = Gh { create_exit: 1, open: json!([candidate]), calls: vec![] };
        assert_eq!(create(gh, Some("main")).0.unwrap_err(), "provider_failed");
    }
}

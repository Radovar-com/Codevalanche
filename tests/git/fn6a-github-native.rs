use codevalanche_github::{
    activity::{HttpRequest, HttpResponse, HttpTransport, REMOTE_API_POLICY},
    client::{GhRequest, GhTransport, GithubClient},
    error::CommandResult,
    Result,
};
use serde_json::{json, Value};
use std::path::PathBuf;
#[derive(Default)]
struct Commands {
    calls: Vec<(Vec<String>, u64, usize, String)>,
    output: Option<CommandResult>,
}
impl GhTransport for Commands {
    fn execute(&mut self, r: GhRequest<'_>) -> Result<CommandResult> {
        self.calls
            .push((r.args.to_vec(), r.timeout_ms, r.max_bytes, r.token.into()));
        Ok(self.output.take().unwrap_or(CommandResult {
            exit_code: 0,
            stdout: "[]".into(),
            stderr: String::new(),
        }))
    }
}
fn cwd() -> PathBuf {
    std::env::current_dir().unwrap()
}
#[test]
fn credentials_are_caller_owned_and_empty_token_never_reaches_a_transport() {
    let mut client = GithubClient::new(Commands::default(), "octo/private", cwd(), " ").unwrap();
    assert_eq!(
        client.list(&json!({})).unwrap_err().code,
        "provider_unauthenticated"
    );
    assert!(client.transport.calls.is_empty());
}
#[test]
fn pr_reads_carry_exact_native_command_budgets() {
    let mut client = GithubClient::new(
        Commands::default(),
        "octo/private",
        cwd(),
        " fixture-token ",
    )
    .unwrap();
    assert_eq!(
        client.list(&json!({"state":"all","limit":5})).unwrap(),
        json!([])
    );
    let request = &client.transport.calls[0];
    assert_eq!(request.1, 30_000);
    assert_eq!(request.2, 8 * 1024 * 1024);
    assert_eq!(request.3, "fixture-token");
    assert_eq!(request.0.last().unwrap(), "5");
}
#[test]
fn output_cap_is_checked_before_parsing_and_no_retry_occurs() {
    let transport = Commands {
        output: Some(CommandResult {
            exit_code: 0,
            stdout: " ".repeat(8 * 1024 * 1024 + 1),
            stderr: String::new(),
        }),
        ..Default::default()
    };
    let mut client = GithubClient::new(transport, "octo/private", cwd(), "fixture-token").unwrap();
    assert_eq!(
        client.list(&json!({})).unwrap_err().code,
        "provider_unavailable"
    );
    assert_eq!(client.transport.calls.len(), 1);
}
#[test]
fn repository_binding_and_comment_confirmation_precede_all_external_work() {
    let mut client =
        GithubClient::new(Commands::default(), "octo/private", cwd(), "fixture-token").unwrap();
    let target = json!({"repository":"other/repo","kind":"issue","number":1,"url":"https://github.com/other/repo/issues/1"});
    assert!(client.comment(&target, "Done", false).is_err());
    assert!(client.comment(&target, "Done", true).is_err());
    assert!(client.transport.calls.is_empty());
}
#[derive(Default)]
struct HttpFixture {
    calls: Vec<String>,
    responses: std::collections::VecDeque<Value>,
    error_status: Option<u16>,
}
impl HttpTransport for HttpFixture {
    fn get_many(&mut self, requests: &[HttpRequest]) -> Vec<Result<HttpResponse>> {
        requests.iter().map(|request| self.get(request)).collect()
    }
    fn get(&mut self, r: &HttpRequest) -> Result<HttpResponse> {
        self.calls.push(r.url.clone());
        assert_eq!(r.policy.max_response_bytes, 64 * 1024 * 1024);
        assert_eq!(r.policy.response_total_timeout_ms, 310_000);
        Ok(match self.responses.pop_front() {
            Some(value) => HttpResponse {
                status: 200,
                body: serde_json::to_vec(&value).unwrap(),
            },
            None => HttpResponse {
                status: self.error_status.unwrap_or(429),
                body: b"{}".to_vec(),
            },
        })
    }
}
#[test]
fn rate_limit_is_one_request_and_never_an_empty_available_model() {
    let mut http = HttpFixture::default();
    let result = codevalanche_github::activity::read(
        &mut http,
        &json!({"initialized":true,"currentBranch":"feature"}),
        "origin\thttps://github.com/octo/private.git (fetch)",
        Some("fixture-token"),
    );
    assert_eq!(result["available"], false);
    assert_eq!(result["reason"], "github_api_429");
    assert_eq!(http.calls.len(), 1);
    assert_eq!(REMOTE_API_POLICY.max_concurrent, 8);
    assert_eq!(REMOTE_API_POLICY.max_queue, 32);
    assert_eq!(REMOTE_API_POLICY.queue_timeout_ms, 10_000);
    assert_eq!(REMOTE_API_POLICY.dns_timeout_ms, 5_000);
    assert_eq!(REMOTE_API_POLICY.response_headers_timeout_ms, 35_000);
    assert_eq!(REMOTE_API_POLICY.response_body_idle_timeout_ms, 35_000);
    assert_eq!(REMOTE_API_POLICY.max_redirects, 0);
}
#[test]
fn activity_projects_responsibility_from_a_check_and_requested_reviewers_without_an_account() {
    let mut http = HttpFixture {
        responses: [
            json!([{"number":42}]),
            json!({
                "head":{"sha":"fixture","ref":"feature"},
                "requested_reviewers":[{"login":"octo-review"},{"login":null}],
                "requested_teams":[{"slug":"platform-team"},{"name":"no slug"}],
            }),
            json!({"check_runs":[
                {"name":"Unit tests","status":"in_progress","app":{"name":"Fixture CI"}},
                {"name":"Legacy check","status":"queued","app":null},
                {"name":"Build","status":"completed","conclusion":"failure","app":{"slug":"fixture-build"}}
            ]}),
            json!([]),
            json!([]),
        ]
        .into(),
        ..Default::default()
    };
    let result = codevalanche_github::activity::read(
        &mut http,
        &json!({"initialized":true,"currentBranch":"feature"}),
        "origin\thttps://github.com/octo/private.git (fetch)",
        None,
    );
    let pr = &result["pullRequest"];
    assert_eq!(result["available"], true);
    assert_eq!(
        pr["requestedReviewers"],
        json!(["octo-review", "platform-team"])
    );
    assert_eq!(pr["checks"][0]["status"], "in_progress");
    assert_eq!(pr["checks"][0]["appName"], "Fixture CI");
    assert!(pr["checks"][1].get("appName").is_none());
    assert_eq!(pr["checks"][2]["appName"], "fixture-build");
    assert_eq!(http.calls.len(), 5);
}
#[test]
fn activity_retains_an_integration_block_without_guessing_a_conflict_or_reviewer() {
    let mut http = HttpFixture {
        responses: [
            json!([{"number":42}]),
            json!({
                "head":{"sha":"fixture","ref":"feature"},
                "mergeable":true,
                "mergeable_state":"blocked",
                "requested_reviewers":[],
                "requested_teams":[],
            }),
            json!({"check_runs":[{"name":"Unit tests","status":"completed","conclusion":"success"}]}),
            json!([]),
            json!([]),
        ]
        .into(),
        ..Default::default()
    };
    let result = codevalanche_github::activity::read(
        &mut http,
        &json!({"initialized":true,"currentBranch":"feature"}),
        "origin\thttps://github.com/octo/private.git (fetch)",
        None,
    );
    let pr = &result["pullRequest"];
    assert_eq!(pr["mergeBlocked"], true);
    assert_eq!(pr["conflictState"], "mergeable");
    assert_eq!(pr["requestedReviewers"], json!([]));
}
#[test]
fn activity_http_failure_reasons_are_exact_status_codes() {
    for status in [401, 403, 429] {
        let mut http = HttpFixture {
            error_status: Some(status),
            ..Default::default()
        };
        let result = codevalanche_github::activity::read(
            &mut http,
            &json!({"initialized":true,"currentBranch":"feature"}),
            "origin\thttps://github.com/octo/private.git (fetch)",
            None,
        );
        assert_eq!(result["available"], false);
        assert_eq!(result["reason"], format!("github_api_{status}"));
        assert_eq!(http.calls.len(), 1);
    }
}
#[test]
fn activity_distinguishes_a_missing_provider_answer_from_no_open_pull_request() {
    for (body, available) in [(json!(null), false), (json!([]), true)] {
        let mut http = HttpFixture {
            responses: [body].into(),
            ..Default::default()
        };
        let result = codevalanche_github::activity::read(
            &mut http,
            &json!({"initialized":true,"currentBranch":"feature"}),
            "origin\thttps://github.com/octo/private.git (fetch)",
            None,
        );
        assert_eq!(result["available"], available);
        assert!(result["pullRequest"].is_null());
        assert_eq!(http.calls.len(), 1);
    }
}
#[test]
fn import_and_identity_parsers_do_not_execute_a_repository_operation() {
    let parsed = codevalanche_github::source::parse(&json!(
        "https://github.com/octo/private.git#feature/ui"
    ));
    let plan = codevalanche_github::source::import_plan(
        &parsed["source"],
        &json!({"startRequestId":"request-1"}),
    );
    assert_eq!(plan["ok"], true);
    let argv = &plan["plan"]["argv"];
    assert_eq!(argv[0], "clone");
    assert_eq!(argv[argv.as_array().unwrap().len() - 3], "--");
    assert_ne!(plan["plan"]["planIdentity"], Value::Null);
}

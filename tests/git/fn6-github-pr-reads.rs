#[test]
fn pr_reads_distinguish_command_failure_invalid_json_and_wrong_shape() {
    let (_temp, ctx, m, process) = fixture();
    let service = GithubService::new();
    for (tail, number, shape_error) in [
        ("pull-requests", None, "gh pr list did not return an array"),
        ("pull-requests/42", Some("42"), "payload is not an object"),
    ] {
        let req = request(&m, "GET", tail, &Value::Null);
        for (exit, stdout, status, code, detail) in [
            (
                1,
                "no pull requests found",
                404,
                "pull_request_not_found",
                "no pull requests found",
            ),
            (0, "{", 502, "payload_invalid", "GitHub returned invalid JSON"),
            (0, "null", 502, "payload_invalid", shape_error),
        ] {
            *process.before_command.lock().unwrap() = Some(Arc::new(move |_, _| {
                Some(Ok(CommandOutput {
                    exit_code: Some(exit),
                    stdout: stdout.into(),
                    stderr: String::new(),
                }))
            }));
            let response = service.handle(&ctx, &req, &params(&m, number));
            assert_eq!(response.status, status, "{}", response.body);
            assert_eq!(response.body["code"], code);
            assert_eq!(response.body["detail"], detail);
            let mut calls = process.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            let call = calls.pop().unwrap();
            assert_eq!(call.args[1], if number.is_some() { "view" } else { "list" });
            assert_eq!(call.timeout_ms, 30_000);
            assert_eq!(call.max_output, 8 * 1024 * 1024);
            assert!(!call.env.contains_key("GH_REPO"));
        }
    }
}

#[test]
fn pr_reads_keep_detail_when_optional_comment_json_is_invalid() {
    let (_temp, ctx, m, process) = fixture();
    *process.before_command.lock().unwrap() = Some(Arc::new(|spec, _| {
        (spec.args[0] == "api").then(|| output("{"))
    }));
    let response = GithubService::new().handle(
        &ctx,
        &request(&m, "GET", "pull-requests/4211", &Value::Null),
        &params(&m, Some("4211")),
    );
    assert_eq!(response.status, 200, "{}", response.body);
    let detail = &response.body["pullRequest"];
    assert_eq!(detail["number"], 4211);
    assert_eq!(detail["state"], "open");
    assert_eq!(detail["reviewComments"], json!([]));
    let calls = process.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].timeout_ms, 30_000);
    for call in &calls[1..] {
        assert_eq!(call.args[0], "api");
        assert_eq!(call.timeout_ms, 15_000);
    }
}

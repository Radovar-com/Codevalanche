use super::*;
#[test]
fn routes_cover_every_method_with_authority() {
    assert_eq!(ROUTES.len(), 6);
    assert_eq!(ROUTES[0].action("POST"), Some("workspace.edit"));
    assert_eq!(ROUTES[1].action("GET"), Some("workspace.read"));
    assert_eq!(ROUTES[3].action("GET"), Some("workspace.read"));
    assert_eq!(ROUTES[3].action("POST"), None);
    assert_eq!(ROUTES[4].action("POST"), Some("workspace.edit"));
}
#[test]
fn route_bounds_and_refusals_match_the_typescript_boundary() {
    assert_eq!(
        route_contract(&json!({"op":"limit","raw":"101"}))["code"],
        "request_invalid"
    );
    assert_eq!(route_contract(&json!({"op":"limit","raw":""}))["value"], 30);
    assert_eq!(
        route_contract(&json!({"op":"number","raw":"0001"}))["ok"],
        false
    );
    assert_eq!(
        route_contract(&json!({"op":"state","raw":"ALL"}))["ok"],
        false
    );
    assert_eq!(
        route_contract(&json!({"op":"watchBody","body":{"action":"start","unexpected":true}}))
            ["value"],
        false
    );
    assert_eq!(
        route_contract(
            &json!({"op":"taskBody","body":{"action":"comment","input":"x","body":"x"}})
        )["value"],
        false
    );
}
include!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/git/fn6-github-native.rs"
));

fn issue_fixture() -> (tempfile::TempDir, Context, Value, Arc<Scripted>) {
    let fixture = fixture_in(fixture_root(), |_| {});
    *fixture.3.before_command.lock().unwrap() = Some(Arc::new(|spec, _| {
        if spec.args.last().is_some_and(|s| s == "remote.origin.url") {
            return Some(output("https://github.com/octo/repo.git\n"));
        }
        if spec.args.first().is_some_and(|s| s == "issue") && spec.args[1] == "view" {
            return Some(output(json!({"number":7,"url":"https://github.com/octo/repo/issues/7","title":"Test","body":"Broken","labels":[],"comments":[{"body":"More details"}]}).to_string()));
        }
        None
    }));
    fixture
}

#[test]
fn issue_intake_rejects_foreign_repository_before_gh() {
    let (_t, ctx, m, process) = issue_fixture();
    let service = GithubService::new();
    let foreign = "https://github.com/other/repo/issues/7";
    for body in [
        json!({"action":"read","input":foreign}),
        json!({"action":"comment","input":foreign,"body":"result","confirmed":true}),
    ] {
        let response = service.handle(&ctx, &request(&m, "POST", "github-task", &body), &params(&m, None));
        assert_eq!(response.body["code"], "issue_project_mismatch");
        assert!(!process.calls.lock().unwrap().iter().any(|call| call.program.ends_with("fixture-gh.exe") || call.program.ends_with("fixture-gh")));
    }
}

#[test]
fn issue_intake_accepts_project_shortcut_and_link_only_with_confirmation_for_comment() {
    let (_t, ctx, m, process) = issue_fixture();
    let service = GithubService::new();
    let link = "https://github.com/OCTO/repo/issues/7";
    let send = |body: Value| service.handle(&ctx, &request(&m, "POST", "github-task", &body), &params(&m, None));
    for input in ["/issue 7", link] {
        let response = send(json!({"action":"read","input":input}));
        assert_eq!(response.status, 200, "{}", response.body);
        assert!(response.body["task"]["context"].as_str().unwrap().contains("More details"));
    }
    assert_eq!(send(json!({"action":"comment","input":link,"body":"result","confirmed":false})).status, 400);
    assert_eq!(send(json!({"action":"comment","input":link,"body":"result","confirmed":true})).status, 200);
    assert_eq!(process.calls.lock().unwrap().iter().filter(|call| call.args.get(1).is_some_and(|s| s == "comment")).count(), 1);
}
include!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/git/fn6-watch-proposal.rs"
));
include!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/git/fn6-pr-template.rs"
));

fn watch_proposal_request(service: &GithubService, ctx: &Context, m: &Value, id: &str, body: Value) -> Response {
    let mut req = watch_req(m, "POST", &body);
    req.query.insert("agentConversationId".into(), id.into());
    service.handle(ctx, &req, &params(m, Some("4211")))
}

#[test]
fn watch_proposal_identity_tracks_revision_not_comments_or_order() {
    let mut detail = json!({"headRefName":"feature", "number":1, "updatedAtIso":"a", "headSha":"1".repeat(40),
        "checks":{"checks":[{"name":"build", "bucket":"failing"}, {"name":"tests", "bucket":"failing"}]}});
    let key = |pr: &Value| watch::watch_fix_key(pr, "checks_failing");
    let before = key(&detail);
    detail["updatedAtIso"] = json!("b");
    detail["checks"]["checks"].as_array_mut().unwrap().reverse();
    assert_eq!(key(&detail), before);
    detail["headSha"] = json!("2".repeat(40));
    assert_ne!(key(&detail), before);
}

#[test]
fn watch_proposal_scoped_restart_checks_head_and_requires_saved_draft() {
    let (_t, ctx, m, process) = fixture();
    write_git_settings(&ctx.projects.profile_dir.join("settings.json"),
        json!({"watchAndFixPullRequests":true, "autoMergeWhenReady":false, "watchInstructions":"Test offline"}));
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let id = "pr-thread";
    let copy = codevalanche_projects::git::owned_worktree_path(&ctx.projects, &m, id);
    fixture_git(root, &["worktree", "add", "-b", "feature", copy.to_str().unwrap(), "HEAD"]);
    let sha = fixture_git(&copy, &["rev-parse", "HEAD"]);
    {
        let mut pr = process.pr.lock().unwrap();
        pr["headRefOid"] = json!(sha);
        pr["headRefName"] = json!("feature");
        pr["url"] = json!("https://github.com/octo/repo/pull/4211");
    }
    let post = |s: &GithubService, id: &str, body| watch_proposal_request(s, &ctx, &m, id, body);
    let s = GithubService::new();
    let started = post(&s, id, json!({"action":"start"}));
    assert_eq!(started.status, 200, "{}", started.body);
    let first = wait_fix(&s, &ctx, &m);
    assert_eq!(first["conversationId"], id);
    let key = &first["pendingFix"]["fixKey"];
    let prompt = first["pendingFix"]["prompt"].as_str().unwrap();
    assert!(prompt.contains(&sha) && prompt.contains("Test offline"));
    assert!(!prompt.contains("commit and push"));
    for _ in 0..3 {
        let r = post(&s, id, json!({"action":"tick"}));
        assert_eq!(&r.body["watch"]["pendingFix"]["fixKey"], key);
        assert!(r.body["watch"]["pendingFix"]["acknowledgedAt"].is_null());
    }
    drop(s);
    let s = GithubService::new();
    let second = wait_fix(&s, &ctx, &m);
    assert_eq!(second["conversationId"], id);
    assert_eq!(&second["pendingFix"]["fixKey"], key);
    let review = json!({"action":"review_fix", "fixKey":key, "conversationId":id,
        "headSha":sha, "headRefName":"feature", "url":"https://github.com/octo/repo/pull/4211"});
    let ack = json!({"action":"acknowledge_fix", "fixKey":key});
    assert_eq!(post(&s, "different", review.clone()).status, 409);
    let mut stale_url = review.clone();
    stale_url["url"] = json!("https://github.com/other/repo/pull/4211");
    assert_eq!(post(&s, id, stale_url).status, 409);
    assert_eq!(post(&s, id, ack.clone()).status, 409);
    fixture_git(&copy, &["switch", "-c", "wrong"]);
    assert_eq!(post(&s, id, review.clone()).status, 409);
    fixture_git(&copy, &["switch", "feature"]);
    // Same ref, different local commit. The actor must neither switch nor reset.
    fixture_git(&copy, &["commit", "--allow-empty", "-m", "local only"]);
    let local = fixture_git(&copy, &["rev-parse", "HEAD"]);
    assert_eq!(post(&s, id, review.clone()).status, 409);
    assert_eq!(fixture_git(&copy, &["rev-parse", "HEAD"]), local);
    fixture_git(&copy, &["switch", "--detach", &sha]);
    assert_eq!(post(&s, id, review.clone()).status, 409);
    fixture_git(&copy, &["branch", "-m", "feature", "local-only"]);
    fixture_git(&copy, &["switch", "-c", "feature", &sha]);
    process.pr.lock().unwrap()["headRefOid"] = json!("f".repeat(40));
    assert_eq!(post(&s, id, review.clone()).status, 409);
    process.pr.lock().unwrap()["headRefOid"] = json!(sha);
    let checked = post(&s, id, review.clone());
    assert_eq!(checked.status, 200, "{}", checked.body);
    assert_eq!(checked.body["watch"]["pendingFix"]["prompt"], prompt);
    codevalanche_projects::studio::ui::handle(&ctx.projects, &m, "PATCH",
        &json!({"conversationId":id, "composerDraft":{"body":prompt, "updatedAt":"2026-10-28T20:00:00.000Z"}})).unwrap();
    assert_eq!(post(&s, "different", ack.clone()).status, 409);
    // A real failed receipt must leave the saved draft and the same proposal
    // intact. Only the fixture's private watch file is moved.
    let journal = ctx.projects.profile_dir.join("pull-request-watches.json");
    let backup = journal.with_extension("before");
    fs::rename(&journal, &backup).unwrap();
    fs::create_dir(&journal).unwrap();
    assert_eq!(post(&s, id, ack.clone()).status, 500);
    assert!(watch_status(&s, &ctx, &m)["pendingFix"]["acknowledgedAt"].is_null());
    fs::rename(&journal, journal.with_extension("obstacle")).unwrap();
    fs::rename(&backup, &journal).unwrap();
    let accepted = post(&s, id, ack.clone());
    assert_eq!(post(&s, id, ack).status, 409);
    assert_eq!(accepted.status, 200, "{}", accepted.body);
    let history = accepted.body["watch"]["history"].as_array().unwrap();
    assert_eq!(history.iter().filter(|row| row["action"] == "fix_acknowledged").count(), 1);
    let document = fs::read_to_string(&journal).unwrap();
    assert!(!document.contains("Test offline"));
    assert!(!document.contains("repositoryPath"));
    assert_eq!(watch::read_document(&document)["entries"][0]["lastFixKey"], *key);
    assert!(accepted.body["watch"]["pendingFix"]["acknowledgedAt"].is_string());
    drop(s);
    let s = GithubService::new();
    let status = wait_watch(&s, &ctx, &m, "lastTickAt");
    assert!(status["pendingFix"].is_null());
    assert_eq!(status["lastPlan"]["reason"], "fix_already_requested");
    assert_eq!(post(&s, id, review).status, 409);
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
    assert_eq!(fixture_git(&copy, &["rev-parse", "HEAD"]), sha);
    // A formerly scoped checkout must never silently fall back to main.
    let canonical_copy = copy.canonicalize().unwrap();
    let moved = copy.with_file_name("relocated");
    fixture_git(root, &["worktree", "move", copy.to_str().unwrap(), moved.to_str().unwrap()]);
    let after_move = post(&s, id, json!({"action":"tick"}));
    assert!(after_move.body["watch"]["lastError"].is_string(), "{}", after_move.body);
    let calls = process.calls.lock().unwrap();
    let reads: Vec<_> = calls.iter()
        .filter(|c| c.args.get(1).is_some_and(|s| s == "view") && c.args[0] == "pr")
        .collect();
    assert!(reads.len() >= 6 && reads.iter().all(|c| c.cwd == canonical_copy));
    assert!(!calls.iter().any(|c| c.args.iter().any(|a| matches!(a.as_str(), "push" | "commit" | "merge" | "comment"))));
}

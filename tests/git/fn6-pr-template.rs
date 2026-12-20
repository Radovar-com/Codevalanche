// Real local repositories. GitHub, publication and generation are Scripted ports.
fn template_fixture(root: &Path) -> std::path::PathBuf {
    fs::create_dir(root.join(".github")).unwrap();
    let path = root.join(".github/PULL_REQUEST_TEMPLATE.md");
    fs::write(&path, "## Local template\n- [ ] Verify\n").unwrap();
    path
}

#[test]
fn template_preview_is_local_without_model_and_explicit_generation_receives_the_template() {
    let (_temp, mut ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["switch", "-c", "feature/template"]);
    let path = template_fixture(root);
    fixture_git(root, &["add", "--", ".github/PULL_REQUEST_TEMPLATE.md"]);
    fixture_git(root, &["commit", "--quiet", "--no-verify", "-m", "New template"]);
    let generation = Arc::new(Generation::default());
    ctx.generation = generation.clone();
    ctx.default_model_id = None;
    let service = GithubService::new();
    let preview = service.handle(&ctx,
        &request(&m, "GET", "pull-requests?view=template", &Value::Null), &params(&m, None));
    assert_eq!(preview.status, 200, "{}", preview.body);
    assert_eq!(preview.body["canGenerate"], false);
    assert_eq!(preview.body["body"], fs::read_to_string(&path).unwrap());
    assert_eq!(preview.body["template"]["relativePath"], ".github/PULL_REQUEST_TEMPLATE.md");
    assert!(generation.0.lock().unwrap().is_empty());
    assert!(process.calls.lock().unwrap().is_empty());
    let generate = |model: Value| service.handle(&ctx,
        &request(&m, "POST", "pull-requests", &model), &params(&m, None));
    let refused = generate(json!({"generate":"description","base":"main"}));
    assert_eq!(refused.body["code"], "model_not_configured");
    assert!(generation.0.lock().unwrap().is_empty());
    let result = generate(json!({"generate":"description","base":"main","modelId":"explicit-model"}));
    assert_eq!(result.status, 200, "{}", result.body);
    assert_eq!(result.body["suggestion"]["template"], preview.body["template"]);
    let prompts = generation.0.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].split("fill in its sections").nth(1).unwrap().contains("## Local template"));
}

#[test]
fn template_unreadable_refuses_both_creation_routes_before_publication_and_generation() {
    let (_temp, mut ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["switch", "-c", "feature/template"]);
    let path = template_fixture(root);
    fixture_git(root, &["add", "--", ".github/PULL_REQUEST_TEMPLATE.md"]);
    fixture_git(root, &["commit", "--quiet", "--no-verify", "-m", "New template"]);
    let generation = Arc::new(Generation::default());
    ctx.generation = generation.clone();
    let service = GithubService::new();
    let head = fixture_git(root, &["rev-parse", "HEAD"]);
    for bad in [vec![0xff, 0x11], vec![0], vec![b'x'; 20_001]] {
        fs::write(&path, &bad).unwrap();
        let reviewed = stage_lifecycle(root);
        for req in [
            request(&m, "GET", "pull-requests?view=template", &Value::Null),
            request(&m, "POST", "pull-requests", &json!({"generate":"description","base":"main","modelId":"explicit-model"})),
            request(&m, "POST", "pull-requests", &json!({"title":"Prepared","body":"My local text"})),
            lifecycle_request(&m, "create", "feature/blocked", &reviewed),
        ] {
            let response = service.handle(&ctx, &req, &params(&m, None));
            assert_eq!(response.status, 409, "{}", response.body);
            assert_eq!(response.body["code"], "pull_request_template_unreadable", "{}", response.body);
        }
        assert_eq!(fs::read(&path).unwrap(), bad);
        assert_eq!(fixture_git(root, &["rev-parse", "HEAD"]), head);
        assert_eq!(fixture_git(root, &["branch", "--show-current"]), "feature/template");
        assert_eq!(codevalanche_projects::git::status(root).unwrap()["statusToken"], reviewed["statusToken"]);
    }
    assert!(generation.0.lock().unwrap().is_empty());
    assert!(process.calls.lock().unwrap().iter().all(|c| {
        !matches!(bare_args(c).first(), Some(&"push") | Some(&"switch") | Some(&"commit"))
            && !c.args.iter().any(|arg| arg == "create")
    }));
}

#[test]
fn template_staged_publish_uses_exact_text_and_cancel_restores_index_and_branch() {
    for cancel in [true, false] {
        let (_temp, ctx, m, process) = fixture();
        let root = Path::new(m["rootDir"].as_str().unwrap());
        let path = template_fixture(root);
        let text = fs::read_to_string(&path).unwrap();
        let reviewed = stage_lifecycle(root);
        process.cancel_after_switch.store(cancel, Ordering::SeqCst);
        let req = request(&m, "POST", "pull-requests", &json!({
            "title":"Prepared","base":"main","lifecycle":{
                "branchMode":"create","branchName":"feature/template",
                "commitMessage":"Prepared","statusToken":reviewed["statusToken"]
            }
        }));
        let response = GithubService::new().handle(&ctx, &req, &params(&m, None));
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        let calls = process.calls.lock().unwrap();
        let create = calls.iter().find(|c| c.args.get(1).is_some_and(|s| s == "create"));
        if cancel {
            assert_eq!(response.status, 503, "{}", response.body);
            assert!(create.is_none());
            assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
            assert_eq!(codevalanche_projects::git::status(root).unwrap()["statusToken"], reviewed["statusToken"]);
            let rollback = &response.body["receipt"]["rollback"];
            assert_eq!(rollback["localRestoration"], "complete");
            assert_eq!(rollback["remoteDisposition"], "not_published");
        } else {
            assert_eq!(response.status, 201, "{}", response.body);
            assert_eq!(response.body["pullRequest"]["template"]["relativePath"], ".github/PULL_REQUEST_TEMPLATE.md");
            assert!(create.unwrap().args.windows(2).any(|a| a == ["--body", &text]));
        }
    }
}

#[test]
fn template_invalid_on_attach_only_restores_local_work_before_any_push() {
    let (_temp, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["switch", "-c", "feature/invalid"]);
    let path = template_fixture(root);
    fs::write(&path, [0xff]).unwrap();
    fixture_git(root, &["add", "--", ".github/PULL_REQUEST_TEMPLATE.md"]);
    fixture_git(root, &["commit", "--quiet", "--no-verify", "-m", "Invalid destination"]);
    let target = fixture_git(root, &["rev-parse", "HEAD"]);
    fixture_git(root, &["switch", "main"]);
    let reviewed = stage_lifecycle(root);
    let response = GithubService::new().handle(&ctx,
        &lifecycle_request(&m, "attach", "feature/invalid", &reviewed), &params(&m, None));
    assert_eq!(response.status, 409, "{}", response.body);
    assert_eq!(response.body["code"], "pull_request_template_unreadable");
    assert_eq!(response.body["receipt"]["rollback"]["localRestoration"], "complete");
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
    assert_eq!(fixture_git(root, &["rev-parse", "feature/invalid"]), target);
    assert_eq!(codevalanche_projects::git::status(root).unwrap()["statusToken"], reviewed["statusToken"]);
    assert!(!path.exists());
    assert!(process.calls.lock().unwrap().iter().all(|c| {
        !matches!(bare_args(c).first(), Some(&"push") | Some(&"commit"))
            && !c.args.iter().any(|arg| arg == "create")
    }));
}

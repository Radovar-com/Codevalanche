/// `main` ignores `local.env`, and `feature/tracks-it` has its own.
fn branch_with_its_own_ignored_file(root: &Path, mine: &str) -> String {
    fixture_git(root, &["switch", "-c", "feature/tracks-it"]);
    fs::write(root.join("local.env"), "theirs\n").unwrap();
    fixture_git(root, &["add", "--", "local.env"]);
    fixture_git(root, &["commit", "--quiet", "--no-verify", "-m", "Their settings"]);
    let theirs = fixture_git(root, &["rev-parse", "HEAD"]);
    fixture_git(root, &["switch", "main"]);
    fs::create_dir_all(root.join(".git/info")).unwrap();
    fs::write(root.join(".git/info/exclude"), format!("{mine}\n")).unwrap();
    fs::write(root.join(mine), "mine\n").unwrap();
    theirs
}
#[test]
fn a_pull_request_on_an_existing_branch_keeps_the_ignored_files_of_the_folder() {
    a_pull_request_keeps("local.env");
}
#[test]
#[cfg_attr(not(windows), ignore = "needs a disk that takes Local.env and local.env for one file, as Windows does")]
fn a_pull_request_on_an_existing_branch_keeps_an_ignored_file_whose_name_differs_in_letter_case() {
    a_pull_request_keeps("Local.env");
}
fn a_pull_request_keeps(mine: &str) {
    let (_t, ctx, m, _) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let theirs = branch_with_its_own_ignored_file(root, mine);
    let reviewed = stage_lifecycle(root);
    let ask = || {
        let request = lifecycle_request(&m, "attach", "feature/tracks-it", &reviewed);
        GithubService::new().handle(&ctx, &request, &params(&m, None))
    };

    let refused = ask();
    assert_eq!(fs::read_to_string(root.join(mine)).unwrap(), "mine\n", "{}", refused.body);
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(refused.body["code"], "ignored_files_in_the_way", "{}", refused.body);
    assert_eq!(refused.body["files"], json!([mine]));
    assert_eq!(refused.body["receipt"]["rollback"]["localRestoration"], "complete", "{}", refused.body);
    assert_eq!(fixture_git(root, &["branch", "--show-current"]), "main");
    assert_eq!(fixture_git(root, &["rev-parse", "refs/heads/feature/tracks-it"]), theirs);
    assert_eq!(codevalanche_projects::git::status(root).unwrap()["statusToken"], reviewed["statusToken"]);

    // Once it is out of the way the same request goes through.
    fs::rename(root.join(mine), root.join(".git/mine")).unwrap();
    let published = ask();
    assert_eq!(published.status, 201, "{}", published.body);
}
#[test]
fn undoing_a_pull_request_keeps_an_ignored_file_made_meanwhile() {
    undoing_a_pull_request_keeps("local.env");
}
#[test]
#[cfg_attr(not(windows), ignore = "needs a disk that takes Local.env and local.env for one file, as Windows does")]
fn undoing_a_pull_request_keeps_an_ignored_file_whose_name_differs_in_letter_case() {
    undoing_a_pull_request_keeps("Local.env");
}
fn undoing_a_pull_request_keeps(mine: &str) {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fixture_git(root, &["branch", "feature/without-it"]);
    fs::write(root.join("local.env"), "of main\n").unwrap();
    fixture_git(root, &["add", "--", "local.env"]);
    fixture_git(root, &["commit", "--quiet", "--no-verify", "-m", "Settings on main"]);
    fs::create_dir_all(root.join(".git/info")).unwrap();
    fs::write(root.join(".git/info/exclude"), format!("{mine}\n")).unwrap();
    let reviewed = stage_lifecycle(root);
    process.push_failure.store(true, Ordering::SeqCst);
    let file = root.join(mine);
    *process.after_local_success.lock().unwrap() = Some(Arc::new(move |spec, _| {
        if bare_args(spec).first() == Some(&"switch") && !file.exists() {
            fs::write(&file, "made meanwhile\n").unwrap();
        }
        None
    }));
    let request = lifecycle_request(&m, "attach", "feature/without-it", &reviewed);
    let response = GithubService::new().handle(&ctx, &request, &params(&m, None));
    assert_eq!(response.body["ok"], false, "{}", response.body);
    assert_eq!(fs::read_to_string(root.join(mine)).unwrap(), "made meanwhile\n", "{}", response.body);
    assert_eq!(response.body["receipt"]["rollback"]["localRestoration"], "partial", "{}", response.body);
}
#[test]
fn bringing_main_up_to_date_after_a_merge_keeps_ignored_files() {
    bringing_main_up_to_date_keeps("local.env");
}
#[test]
#[cfg_attr(not(windows), ignore = "needs a disk that takes Local.env and local.env for one file, as Windows does")]
fn bringing_main_up_to_date_keeps_an_ignored_file_whose_name_differs_in_letter_case() {
    bringing_main_up_to_date_keeps("Local.env");
}
fn bringing_main_up_to_date_keeps(mine: &str) {
    let (_t, ctx, m, _) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let before = fixture_git(root, &["rev-parse", "HEAD"]);
    let theirs = branch_with_its_own_ignored_file(root, mine);
    fixture_git(root, &["update-ref", "refs/remotes/origin/main", &theirs]);
    let request = request(&m, "POST", "pull-requests/1", &json!({"action": "merge", "method": "merge"}));
    let sync = || transport::fast_forward_local_default_branch(&ctx, &request, root, "main");

    let kept = sync();
    assert_eq!(fs::read_to_string(root.join(mine)).unwrap(), "mine\n", "{kept}");
    assert_eq!(kept["synced"], false, "{kept}");
    assert_eq!(fixture_git(root, &["rev-parse", "HEAD"]), before);
    fs::remove_file(root.join(mine)).unwrap();
    assert_eq!(sync()["synced"], true, "once it is out of the way");
}

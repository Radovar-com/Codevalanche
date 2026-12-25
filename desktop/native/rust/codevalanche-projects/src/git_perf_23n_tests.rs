//! perf-23n: the Activity Git poll says exactly what it said before it
//! stopped computing the change token. Child of `git`, so it reads its
//! private functions.
use super::*;

thread_local! {
    pub(super) static CONFIG_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(super) static DIFF_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn git_read_cost_single_patch_when_displaying_raw_whitespace() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q"]);
    git(root, &["config", "core.autocrlf", "false"]);
    std::fs::write(root.join("file.txt"), "a b\n").unwrap();
    git(root, &["add", "file.txt"]);
    std::fs::write(root.join("file.txt"), "a  b\n").unwrap();
    let ctx = ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let m = json!({"rootDir":root, "id":"fixture"});
    let read = |ignore: &str| {
        let q = BTreeMap::from([
            ("view".into(), "diff".into()),
            ("path".into(), "file.txt".into()),
            ("group".into(), "unstaged".into()),
            ("ignoreWhitespace".into(), ignore.into()),
        ]);
        DIFF_READS.set(0);
        let start = Instant::now();
        let result = crate::read_scope::serve(
            "GET",
            "/api/codevalanche/workspaces/[workspaceId]/git",
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            || handle(&ctx, &m, "GET", "git", &q, &Value::Null),
        ).unwrap();
        eprintln!("ignore={ignore}: {} patch reads in {:?}", DIFF_READS.get(), start.elapsed());
        (result, DIFF_READS.get())
    };
    let (shown, n) = read("0");
    let (hidden, m) = read("1");
    assert!(shown["diff"]["patch"].as_str().unwrap().contains("+a  b"));
    assert_eq!(hidden["diff"]["patch"], "");
    assert_eq!(shown["diff"]["hunks"].as_array().unwrap().len(), 1);
    assert_eq!(shown["diff"]["hunks"], hidden["diff"]["hunks"]);
    assert_eq!((n, m), (1, 2));
}

#[test]
fn git_read_cost_large_totals_preserve_order_and_stop_on_disconnect() {
    let mut raw = (0..4096).map(|i| format!("1\t0\tfile{i}.txt\0")).collect::<String>();
    raw.push_str("-\t-\t\0old.txt\0file2.txt\x003\t2\tfile1.txt\0");
    let start = Instant::now();
    let report = numstat(&raw).unwrap();
    eprintln!("4098 numstat records: {:?}", start.elapsed());
    assert_eq!(report["filesChanged"], 4096);
    assert_eq!(report["linesAdded"], 4097);
    assert_eq!(report["linesDeleted"], 2);
    assert_eq!(report["binaryFiles"], 1);
    assert_eq!(report["renamedFiles"], 1);
    assert_eq!(report["files"][1]["path"], "file1.txt");
    assert_eq!(report["files"][1]["added"], 3);
    assert_eq!(report["files"][2]["originPath"], "old.txt");
    let cancelled = crate::read_scope::serve(
        "GET",
        "/api/codevalanche/workspaces/[workspaceId]/git",
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        || numstat("1\t1\ta.txt\0"),
    );
    assert_eq!(cancelled.unwrap_err().status, 499);
}

pub(super) fn record_config_read() {
    CONFIG_READS.with(|n| n.set(n.get() + 1));
}

#[test]
fn git_changes_reuses_settings_only_within_the_same_read_and_repository() {
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    for (root, value) in [(first.path(), "true"), (second.path(), "false")] {
        git(root, &["init", "-q"]);
        git(root, &["config", "core.autocrlf", value]);
    }
    for i in 0..128 {
        std::fs::write(first.path().join(format!("file-{i}.txt")), "data").unwrap();
    }
    let route = "/api/codevalanche/workspaces/[workspaceId]/git";
    let active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let probe = |root: &Path| run(root, &["config", "--get", "core.autocrlf"]).unwrap().trim().to_owned();
    let mut samples = Vec::new();
    let mut counts = Vec::new();
    let mut token = None;
    for _ in 0..3 {
        CONFIG_READS.with(|n| n.set(0));
        let start = Instant::now();
        let changes = crate::read_scope::serve("GET", route, active.clone(), || status(first.path())).unwrap();
        samples.push(start.elapsed().as_millis());
        counts.push(CONFIG_READS.with(|n| n.get()));
        assert_eq!(changes["untracked"].as_array().unwrap().len(), 128);
        assert_eq!(token.get_or_insert_with(|| changes["statusToken"].clone()), &changes["statusToken"]);
    }
    eprintln!("Git changes: {samples:?} ms, config reads {counts:?}");
    crate::read_scope::serve("GET", route, active.clone(), || {
        assert_eq!(probe(first.path()), "true");
        assert_eq!(probe(second.path()), "false");
    });
    git(first.path(), &["config", "core.autocrlf", "input"]);
    crate::read_scope::serve("HEAD", route, active.clone(), || {
        assert_eq!(probe(first.path()), "input");
    });
    crate::read_scope::serve("POST", route, active, || {
        CONFIG_READS.with(|n| n.set(0));
        assert_eq!(probe(first.path()), "input");
        assert_eq!(probe(first.path()), "input");
        assert_eq!(CONFIG_READS.with(|n| n.get()), 2);
    });
    assert_eq!(counts, [1, 1, 1]);
}

#[test]
fn baseline_reuses_only_core_settings_for_one_capture() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q"]);
    git(root, &["commit", "--allow-empty", "-m", "baseline"]);
    // Warm up the trusted executable check outside the samples.
    run(root, &["rev-parse", "HEAD"]).unwrap();
    let mut counts = Vec::new();
    let mut observed = Vec::new();
    for value in ["true", "false", "input"] {
        git(root, &["config", "core.autocrlf", value]);
        CONFIG_READS.with(|n| n.set(0));
        let start = Instant::now();
        crate::read_scope::git_baseline(|| {
            let top = run(root, &["rev-parse", "--show-toplevel", "--revs-only", "HEAD"]).unwrap();
            assert!(top.lines().count() >= 2);
            let name = format!("untracked-{value}");
            std::fs::write(root.join(&name), b"payload").unwrap();
            let status = run(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]).unwrap();
            assert!(status.contains(&format!("?? {name}\0")));
            eprintln!("Git preturn {value} pair {:?}, config reads {}", start.elapsed(), CONFIG_READS.with(|n| n.get()));
            counts.push(CONFIG_READS.with(|n| n.get()));
            let probe = crate::read_scope::git_settings(root, &trusted_executable().unwrap(), || {
                Ok(BTreeMap::new())
            }).unwrap();
            observed.push(probe.get("core.autocrlf").cloned().unwrap_or_default());
            assert!(probe.keys().all(|key| key.starts_with("core.")));
        });
        let outside = crate::read_scope::git_settings(root, &trusted_executable().unwrap(), || Ok(BTreeMap::new())).unwrap();
        assert!(outside.is_empty());
    }
    assert_eq!(counts, [1, 1, 1]);
    assert_eq!(observed, ["true", "false", "input"]);
}

fn git(root: &Path, args: &[&str]) {
    let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
        .args(args).current_dir(root).status().unwrap().success();
    assert!(ok, "git {args:?}");
}

/// `activity_state` before perf-23n, verbatim: the oracle.
fn legacy_activity_state(root: &Path) -> ProjectsResult<Value> {
    let (initialized, _) = inspect_repository(root)?;
    if !initialized {
        return Ok(
            json!({"initialized":false,"repositoryRoot":null,"headSha":null,"currentBranch":null,"detached":false,"upstream":null,"ahead":0,"behind":0,"staged":0,"unstaged":0,"untracked":0,"conflicted":0,"dirty":false,"defaultBranch":null,"remotes":[],"branches":[]}),
        );
    }
    let s = status(root)?;
    let models = branches(root)?;
    let remotes = run(root, &["remote"])?
        .lines()
        .map(str::to_string)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let mut branch_list = vec![];
    for b in models["branches"].as_array().unwrap() {
        branch_list.push(json!({"name":b["shortName"],"kind":"local","current":b["isHead"],"upstream":b["upstream"],"worktreePath":b["checkedOutInWorktree"].as_str().map(|p|if cfg!(windows){p.replace('/',"\\")}else{p.to_string()})}));
    }
    for b in models["remoteBranches"].as_array().unwrap() {
        if !b["shortName"].as_str().unwrap_or("").ends_with("/HEAD") {
            branch_list.push(json!({"name":b["shortName"],"kind":"remote","current":false,"upstream":null,"worktreePath":null}));
        }
    }
    branch_list.sort_by(|a, b| {
        b["current"]
            .as_bool()
            .cmp(&a["current"].as_bool())
            .then_with(|| {
                crate::recovery::locale_compare(
                    a["name"].as_str().unwrap_or(""),
                    b["name"].as_str().unwrap_or(""),
                )
            })
    });
    let mut default = None;
    for remote in remotes
        .iter()
        .filter(|s| s.as_str() == "origin")
        .chain(remotes.iter().filter(|s| s.as_str() != "origin"))
    {
        if let Ok(s) = run(
            root,
            &[
                "symbolic-ref",
                "--quiet",
                "--short",
                &format!("refs/remotes/{remote}/HEAD"),
            ],
        ) {
            default = Some(
                s.trim()
                    .trim_start_matches(&format!("{remote}/"))
                    .to_string(),
            );
            break;
        }
    }
    if default.is_none() {
        for name in ["main", "master"] {
            if branch_list
                .iter()
                .any(|b| b["name"] == name && b["kind"] == "local")
            {
                default = Some(name.into());
                break;
            }
        }
    }
    let staged = s["staged"].as_array().unwrap().len();
    let unstaged = s["unstaged"].as_array().unwrap().len();
    let untracked = s["untracked"].as_array().unwrap().len();
    let conflicted = s["staged"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| {
            v["indexStatus"].as_str().is_some_and(|s| s == "U")
                || v["worktreeStatus"] == "U"
                || v["indexStatus"] == v["worktreeStatus"]
                    && v["indexStatus"]
                        .as_str()
                        .is_some_and(|s| ["A", "D"].contains(&s))
        })
        .count();
    Ok(
        json!({"initialized":true,"repositoryRoot":s["repositoryRoot"],"headSha":s["headSha"],"currentBranch":s["branch"],"detached":s["detached"],"upstream":s["upstream"],"ahead":s["ahead"].as_u64().unwrap_or(0),"behind":s["behind"].as_u64().unwrap_or(0),"staged":staged,"unstaged":unstaged,"untracked":untracked,"conflicted":conflicted,"dirty":staged+unstaged+untracked+conflicted>0,"defaultBranch":default,"remotes":remotes,"branches":branch_list}),
    )
}

#[test]
fn perf_23n_activity_state_says_exactly_what_it_said_before() {
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    let root = root.as_path();
    // Not a repository yet.
    assert_eq!(activity_state(root).unwrap(), legacy_activity_state(root).unwrap());
    git(root, &["init", "-q", "-b", "main"]);
    // Initialized, no commit.
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    assert_eq!(activity_state(root).unwrap(), legacy_activity_state(root).unwrap());
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "base"]);
    let origin = parent.path().join("origin.git");
    git(root, &["clone", "-q", "--bare", ".", origin.to_str().unwrap()]);
    git(root, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(root, &["fetch", "-q", "origin"]);
    git(root, &["remote", "set-head", "origin", "main"]);
    git(root, &["branch", "-q", "--set-upstream-to", "origin/main"]);
    git(root, &["checkout", "-qb", "feature"]);
    // Staged, unstaged and untracked (one of them in a folder).
    std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(root.join("b.txt"), "b\n").unwrap();
    git(root, &["add", "b.txt"]);
    std::fs::write(root.join("c.txt"), "c\n").unwrap();
    std::fs::create_dir(root.join("dir")).unwrap();
    std::fs::write(root.join("dir").join("d.txt"), "d\n").unwrap();
    let state = activity_state(root).unwrap();
    assert_eq!(state, legacy_activity_state(root).unwrap());
    assert_eq!((state["staged"].as_u64(), state["unstaged"].as_u64(), state["untracked"].as_u64()), (Some(1), Some(1), Some(2)));
    assert_eq!(state["defaultBranch"], "main");
    // A conflict.
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "work"]);
    git(root, &["checkout", "-q", "main"]);
    std::fs::write(root.join("a.txt"), "one\nother\n").unwrap();
    git(root, &["commit", "-qam", "other"]);
    let merge = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "feature"])
        .current_dir(root).output().unwrap();
    assert!(!merge.status.success(), "the fixture needs a conflict");
    let state = activity_state(root).unwrap();
    assert_eq!(state, legacy_activity_state(root).unwrap());
    assert_eq!(state["conflicted"], 1);
    git(root, &["merge", "--abort"]);
    git(root, &["checkout", "-q", "--detach"]);
    assert_eq!(activity_state(root).unwrap(), legacy_activity_state(root).unwrap());
}

/// Timing probe for the perf-23n report on a real repository, not a check:
/// `PERF23N_REPO=<path> cargo test -p codevalanche-projects --release --lib -- --ignored --nocapture perf_23n_probe`
#[test]
#[ignore = "timing probe on a real repository named by PERF23N_REPO; checks nothing"]
fn perf_23n_probe_activity_state() {
    use std::time::Instant;
    let root = std::path::PathBuf::from(std::env::var("PERF23N_REPO").expect("PERF23N_REPO"));
    let t = |label: &str, f: &dyn Fn()| {
        f();
        let start = Instant::now();
        for _ in 0..10 { f(); }
        println!("PERF {label}: {:.1} ms", start.elapsed().as_secs_f64() * 1e3 / 10.0);
    };
    t("activity_state before", &|| { legacy_activity_state(&root).unwrap(); });
    t("activity_state after", &|| { activity_state(&root).unwrap(); });
}

thread_local! {
    pub(super) static COMMANDS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

fn summary_context(root: &Path) -> ProjectsContext {
    ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    }
}

fn summary_read(root: &Path, view: &str) -> ProjectsResult<(Value, Vec<String>)> {
    let m = json!({"rootDir":root, "id":"fixture"});
    summary_route(&summary_context(root), &m, view)
}

fn summary_route(ctx: &ProjectsContext, m: &Value, view: &str) -> ProjectsResult<(Value, Vec<String>)> {
    let q = BTreeMap::from([("view".into(), view.into())]);
    COMMANDS.with(|c| c.borrow_mut().clear());
    CONFIG_READS.set(0);
    let start = Instant::now();
    let result = crate::read_scope::serve(
        "GET",
        "/api/codevalanche/workspaces/[workspaceId]/git",
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        || handle(ctx, m, "GET", "git", &q, &Value::Null),
    )?;
    let commands = COMMANDS.with(|c| c.take());
    eprintln!("{view}: {:?}, config={}, commands={commands:?}", start.elapsed(), CONFIG_READS.get());
    Ok((result, commands))
}

fn compare_summary(root: &Path, expected: usize) {
    let (full, _) = summary_read(root, "changes").unwrap();
    let changes = &full["changes"];
    assert!(changes["statusToken"].is_string());
    let paths = ["staged", "unstaged", "untracked"].iter()
        .flat_map(|group| changes[*group].as_array().unwrap())
        .map(|entry| entry["path"].as_str().unwrap()).collect::<BTreeSet<_>>();
    assert_eq!(paths.len(), expected, "{paths:?}");
    let (response, activity_commands) = summary_read(root, "activity").unwrap();
    let activity = &response["activity"];
    assert_eq!(activity["changedFileCount"], expected);
    for key in ["repositoryRoot", "branch", "detached", "upstream", "ahead", "behind"] {
        assert_eq!(activity[key], changes[key], "{key}");
    }
    for (field, metric) in [("additions", "linesAdded"), ("deletions", "linesDeleted")] {
        let totals = &changes["diffTotals"];
        let expected = totals["staged"][metric].as_u64().zip(totals["unstaged"][metric].as_u64())
            .map(|(a,b)| a+b);
        assert_eq!(activity[field], json!(expected), "{field}");
    }
    let (badge, commands) = summary_read(root, "changes-count").unwrap();
    assert_eq!(badge, json!({"ok":true, "changedFileCount":expected}));
    // The first read of a request makes its private folder with three commands
    // (config, rev-parse and the branch from status); the others share it.
    assert_eq!(commands, ["rev-parse", "config", "rev-parse", "status", "status"]);
    assert_eq!(CONFIG_READS.get(), 1);
    assert_eq!(activity_commands, ["rev-parse", "config", "rev-parse", "status", "status", "diff", "diff", "remote"]);
}

#[test]
fn git_summary_changes_and_activity_follow_real_git() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    git(root, &["init", "-q"]);
    git(root, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    std::fs::write(root.join("a.txt"), "base\n").unwrap();
    compare_summary(root, 1);
    std::fs::write(root.join("old.txt"), "rename me\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "base"]);
    compare_summary(root, 0);
    std::fs::write(root.join("a.txt"), "staged\n").unwrap();
    git(root, &["add", "a.txt"]);
    std::fs::write(root.join("a.txt"), "edited again\n").unwrap();
    git(root, &["mv", "old.txt", "nou cu spațiu.txt"]);
    std::fs::write(root.join("binary.dat"), [0, 1, 0, 2]).unwrap();
    compare_summary(root, 3);
    let outside = tempfile::tempdir().unwrap();
    let ctx = summary_context(outside.path());
    let manifest = json!({"rootDir":root, "id":"fixture"});
    let copy = owned_worktree_path(&ctx, &manifest, "agent");
    std::fs::create_dir_all(copy.parent().unwrap()).unwrap();
    git(root, &["worktree", "add", "-q", "--detach", copy.to_str().unwrap()]);
    compare_summary(&copy, 0);
    std::fs::write(copy.join("new.txt"), "copy only").unwrap();
    compare_summary(&copy, 1);
    for (conversation, expected) in [(None, 3), (Some("agent"), 1), (Some("no-copy"), 3)] {
        let scoped = scope_to_agent_copy(&ctx, manifest.clone(), conversation);
        let (badge, _) = summary_route(&ctx, &scoped, "changes-count").unwrap();
        assert_eq!(badge["changedFileCount"], expected);
    }
    compare_summary(root, 3);
}

#[test]
fn git_summary_conflict_counts_once() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    git(root, &["init", "-q"]);
    git(root, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    std::fs::write(root.join("file"), "base\n").unwrap();
    git(root, &["add", "file"]);
    git(root, &["commit", "-qm", "base"]);
    git(root, &["checkout", "-qb", "other"]);
    std::fs::write(root.join("file"), "other\n").unwrap();
    git(root, &["commit", "-qam", "other"]);
    git(root, &["checkout", "-q", "main"]);
    std::fs::write(root.join("file"), "main\n").unwrap();
    git(root, &["commit", "-qam", "main"]);
    let output = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "merge", "other"])
        .current_dir(root).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(run(root, &["status", "--porcelain"]).unwrap().starts_with("UU "));
    compare_summary(root, 1);
}

#[test]
fn git_summary_rejects_non_repositories_and_nested_directories() {
    let tmp = tempfile::tempdir().unwrap();
    let nested = tmp.path().join("nested");
    std::fs::create_dir(&nested).unwrap();
    for code in ["repository_not_initialized", "inside_another_repository"] {
        if code == "inside_another_repository" {
            git(tmp.path(), &["init", "-q"]);
        }
        let full = summary_read(&nested, "changes").unwrap_err();
        assert_eq!(full.code, code);
        let (activity, _) = summary_read(&nested, "activity").unwrap();
        assert_eq!(activity["activity"]["isGitRepo"], false);
        let badge = summary_read(&nested, "changes-count").unwrap_err();
        assert_eq!((badge.status, badge.code), (full.status, full.code));
    }
}

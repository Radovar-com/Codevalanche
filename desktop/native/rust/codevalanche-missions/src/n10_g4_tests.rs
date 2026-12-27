//! SOL-C / W15: G4 on Windows, real remotes stay local.
use crate::engine_tests::{setup, start, WS};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[test]
fn n10_g4_00_two_ahead_reaches_agent_header() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (missions, _) = setup(&dir);
    let answer = start(&missions, "g4-header", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    missions
        .store
        .update_project(WS, move |p| {
            p.settings.agent_merges.insert(
                id.clone(),
                json!({"remote": {
                    "branch":"main", "upstream":"origin/main", "ahead":2, "behind":0,
                    "fetch":"disabled", "localSha":"local", "remoteSha":"remote"
                }}),
            );
            Ok(())
        })
        .unwrap();
    let p = missions.project_of(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    let overview = crate::views::overview(&p, &agents, false);
    assert_eq!(
        overview["tasks"][0]["remote"]["ahead"],
        json!(2),
        "the agent header must receive the actual two-ahead fact"
    );
    assert_eq!(overview["tasks"][0]["remote"]["behind"], json!(0));
}

fn git(root: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    cmd.current_dir(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("GIT_AUTHOR_NAME", "G4 fixture")
        .env("GIT_AUTHOR_EMAIL", "g4@example.invalid")
        .env("GIT_COMMITTER_NAME", "G4 fixture")
        .env("GIT_COMMITTER_EMAIL", "g4@example.invalid");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

struct Repo {
    root: PathBuf,
    main: PathBuf,
    actor: PathBuf,
    bare: PathBuf,
}
fn repo(case: &str) -> Repo {
    let base = std::env::var_os("SOL_G4_FIXTURES")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("sol-g4-retained"));
    let root = base.join(format!(
        "{case}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let (main, actor, bare) = (
        root.join("owner"),
        root.join("actor"),
        root.join("remote.git"),
    );
    std::fs::create_dir_all(&main).unwrap();
    git(&root, &["init", "--bare", "-q", bare.to_str().unwrap()]);
    git(&main, &["init", "-q", "-b", "main"]);
    let hooks = root.join("empty-hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    git(
        &main,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    git(&main, &["config", "commit.gpgsign", "false"]);
    git(&main, &["config", "core.autocrlf", "false"]);
    git(&main, &["config", "core.longpaths", "true"]);
    git(&main, &["config", "user.name", "G4 fixture"]);
    git(&main, &["config", "user.email", "g4@example.invalid"]);
    std::fs::write(main.join("base.txt"), "base\n").unwrap();
    git(&main, &["add", "base.txt"]);
    git(&main, &["commit", "-qm", "base"]);
    git(&main, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&main, &["push", "-qu", "origin", "main"]); // authorized local bare only
    git(
        &root,
        &[
            "clone",
            "-q",
            "--branch",
            "main",
            bare.to_str().unwrap(),
            actor.to_str().unwrap(),
        ],
    );
    git(
        &actor,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    git(&actor, &["config", "commit.gpgsign", "false"]);
    eprintln!("G4 retained: {}", root.display());
    Repo {
        root,
        main,
        actor,
        bare,
    }
}
fn commit(root: &Path, file: &str, text: &str) {
    std::fs::write(root.join(file), text).unwrap();
    git(root, &["add", "--", file]);
    git(root, &["commit", "-qm", file]);
}
fn advance_remote(r: &Repo) {
    commit(&r.actor, "remote-one.txt", "one\n");
    commit(&r.actor, "remote-two.txt", "two\n");
    git(&r.actor, &["push", "-q", "origin", "main"]);
}

#[test]
fn n10_g4_01_fetch_updates_remote_refs_only() {
    let r = repo("fetch");
    advance_remote(&r);
    let before = git(&r.main, &["rev-parse", "HEAD"]);
    let old_heads = git(
        &r.main,
        &[
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/heads",
        ],
    );
    // This configured refspec would update local branches if blindly used.
    git(
        &r.main,
        &[
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/heads/*",
        ],
    );
    std::fs::write(r.main.join("base.txt"), "owner unsaved\n").unwrap();
    let status = crate::remote::prepare(&r.main, true);
    assert_eq!(status["fetch"], "succeeded", "{status}");
    assert_eq!(status["ahead"], 0);
    assert_eq!(status["behind"], 2);
    assert_eq!(
        git(&r.main, &["rev-parse", "refs/remotes/origin/main"]),
        git(&r.actor, &["rev-parse", "HEAD"])
    );
    assert_eq!(git(&r.main, &["rev-parse", "HEAD"]), before);
    assert_eq!(
        git(
            &r.main,
            &[
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                "refs/heads"
            ]
        ),
        old_heads
    );
    assert_eq!(
        std::fs::read_to_string(r.main.join("base.txt")).unwrap(),
        "owner unsaved\n"
    );
}

#[test]
fn n10_g4_02_fetch_failure_does_not_block_start() {
    let r = repo("offline");
    git(
        &r.main,
        &[
            "remote",
            "set-url",
            "origin",
            r.root.join("missing.git").to_str().unwrap(),
        ],
    );
    let world = std::mem::ManuallyDrop::new(crate::n10_g1a_tests::world(&r.main));
    world
        .missions
        .store
        .update_project(WS, |p| {
            p.settings.fetch_before_start = true;
            Ok(())
        })
        .unwrap();
    world.start_isolated("offline-agent", 1);
    let agent = world.agents().remove(0);
    assert_ne!(agent.state, crate::AgentState::Failed);
    assert!(agent
        .worktree_path
        .as_ref()
        .is_some_and(|p| Path::new(p).is_dir()));
    let p = world.missions.project_of(WS).unwrap();
    assert_eq!(
        p.settings.agent_merges[&agent.agent_id]["remote"]["fetch"],
        "failed"
    );
}

#[test]
fn n10_g4_03_behind_remote_notice_no_pull() {
    let r = repo("behind");
    advance_remote(&r);
    let before = git(&r.main, &["rev-parse", "HEAD"]);
    let world = std::mem::ManuallyDrop::new(crate::n10_g1a_tests::world(&r.main));
    world
        .missions
        .store
        .update_project(WS, |p| {
            p.settings.fetch_before_start = true;
            Ok(())
        })
        .unwrap();
    world.start_isolated("behind-agent", 1);
    let agent = world.agents().remove(0);
    let p = world.missions.project_of(WS).unwrap();
    let status = &p.settings.agent_merges[&agent.agent_id]["remote"];
    assert_eq!(status["ahead"], 0);
    assert_eq!(status["behind"], 2);
    assert_eq!(git(&r.main, &["rev-parse", "HEAD"]), before);
    assert_eq!(
        git(
            Path::new(agent.worktree_path.as_ref().unwrap()),
            &["rev-parse", "HEAD"]
        ),
        before
    );
    let guard = world.host.fake.w();
    let rows = &guard.posts;
    assert_eq!(
        rows.iter()
            .filter(|(_, s)| s.contains("[codevalanche:missions.agentRemote]"))
            .count(),
        1
    );
    assert!(!r.main.join("remote-one.txt").exists());
}

#[test]
fn n10_g4_ahead_diverged_and_no_upstream_are_distinct() {
    let r = repo("ahead");
    commit(&r.main, "local-one.txt", "one\n");
    commit(&r.main, "local-two.txt", "two\n");
    let ahead = crate::remote::prepare(&r.main, false);
    assert_eq!(ahead["ahead"], 2);
    assert_eq!(ahead["behind"], 0);
    advance_remote(&r);
    let divergent = crate::remote::prepare(&r.main, true);
    assert_eq!(divergent["ahead"], 2);
    assert_eq!(divergent["behind"], 2);
    git(&r.main, &["branch", "--unset-upstream"]);
    let unknown = crate::remote::snapshot(&r.main);
    assert!(unknown["ahead"].is_null() && unknown["behind"].is_null());
}

#[test]
fn n10_g4_fetch_is_opt_in_and_settings_are_validated() {
    let r = repo("default-off");
    advance_remote(&r);
    let old_ref = git(&r.main, &["rev-parse", "refs/remotes/origin/main"]);
    assert_eq!(crate::remote::prepare(&r.main, false)["fetch"], "disabled");
    assert_eq!(
        git(&r.main, &["rev-parse", "refs/remotes/origin/main"]),
        old_ref
    );
    assert!(
        !serde_json::from_value::<crate::Settings>(json!({}))
            .unwrap()
            .fetch_before_start
    );
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, _) = setup(&dir);
    let p = m.project_of(WS).unwrap();
    assert!(m
        .set_settings(WS, p.settings_revision, &json!({"fetchBeforeStart":"yes"}))
        .is_err());
    let next = m
        .set_settings(WS, p.settings_revision, &json!({"fetchBeforeStart":true}))
        .unwrap();
    assert!(next.settings.fetch_before_start);
    assert_eq!(crate::views::settings_json(&next)["fetchBeforeStart"], true);
}

#[test]
fn n10_g4_06_conflict_card_lists_files_and_diff() {
    let r = repo("conflicts");
    commit(&r.main, "a.txt", "base-a\n");
    commit(&r.main, "b.txt", "base-b\n");
    let wt = r.root.join("agent-worktree");
    git(
        &r.main,
        &["worktree", "add", "-qb", "worker", wt.to_str().unwrap()],
    );
    let base = crate::merge::worktree_base(wt.to_str().unwrap(), None, None).unwrap();
    commit(&wt, "a.txt", "agent-a\n");
    commit(&wt, "b.txt", "agent-b\n");
    commit(&r.main, "a.txt", "owner-a\n");
    commit(&r.main, "b.txt", "owner-b\n");
    let before = git(&r.main, &["rev-parse", "HEAD"]);
    let outcome = crate::merge::prepare(
        wt.to_str().unwrap(),
        "conflict",
        Some(&base),
        &serde_json::Value::Null,
    );
    let crate::merge::GitMerge::Conflict { files, diffs, .. } = outcome else {
        panic!("expected conflict")
    };
    assert_eq!(files, vec!["a.txt", "b.txt"]);
    assert_eq!(diffs.len(), 2);
    for diff in &diffs {
        assert!(diff["text"].as_str().unwrap().contains("<<<<<<<"));
    }
    assert_eq!(git(&r.main, &["rev-parse", "HEAD"]), before);
    assert_eq!(
        std::fs::read_to_string(r.main.join("a.txt")).unwrap(),
        "owner-a\n"
    );
    assert_eq!(git(&wt, &["status", "--porcelain"]), ""); // W's merge was aborted after capture
}

#[test]
fn n10_g4_07_long_conflict_diff_capped() {
    let r = repo("preview");
    std::fs::write(
        r.main.join("long.txt"),
        (1..=500).map(|n| format!("line {n}\n")).collect::<String>(),
    )
    .unwrap();
    let rows = crate::merge::conflict_diffs(&r.main, &["long.txt".into()]);
    assert_eq!(rows[0]["text"].as_str().unwrap().lines().count(), 200);
    assert!(rows[0]["text"].as_str().unwrap().ends_with("line 200"));
    assert_eq!(rows[0]["remaining"], 300);
    assert_eq!(
        crate::merge::conflict_diffs(&r.main, &["missing.txt".into()])[0]["unavailable"],
        true
    );
}

fn conflicted_lab() -> std::mem::ManuallyDrop<crate::engine_tests::n10_s1_tests::Lab> {
    let lab = std::mem::ManuallyDrop::new(crate::engine_tests::n10_s1_tests::lab());
    commit(&lab.wt, "src/a.rs", "fn a() { agent(); }\n");
    commit(&lab.main, "src/a.rs", "fn a() { owner(); }\n");
    lab.pass();
    assert_eq!(lab.merge()["reason"], "conflict", "{}", lab.merge());
    lab
}

#[test]
fn n10_g4_08_send_to_agent_gives_single_delivery() {
    let lab = conflicted_lab();
    let before = git(&lab.main, &["rev-parse", "HEAD"]);
    let agent = lab.missions.store.agent(&lab.id).unwrap().unwrap();
    lab.missions
        .merge_choice(WS, &agent, "coordinator")
        .unwrap();
    assert_eq!(lab.state(), "resolving");
    // The native agent resolves in W. Its intermediate history is still
    // compressed by the existing candidate path into one delivered commit.
    git(
        &lab.wt,
        &[
            "merge",
            "-q",
            "-s",
            "ours",
            "-m",
            "agent merges base",
            "main",
        ],
    );
    commit(&lab.wt, "src/a.rs", "fn a() { agent(); owner(); }\n");
    let run = lab
        .missions
        .store
        .agent(&lab.id)
        .unwrap()
        .unwrap()
        .run_id
        .unwrap();
    lab.fake
        .set(&run, crate::Phase::Finished, "Both changes kept.", 20);
    lab.missions.tick(WS).unwrap();
    lab.pass();
    if lab.state() == "ready" {
        lab.act("merge_deliver").unwrap();
    }
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert_eq!(
        git(
            &lab.main,
            &["rev-list", "--count", &format!("{before}..HEAD")]
        ),
        "1"
    );
    assert_eq!(
        std::fs::read_to_string(lab.main.join("src/a.rs")).unwrap(),
        "fn a() { agent(); owner(); }\n"
    );
}

#[test]
fn n10_g4_09_resolve_myself_leaves_main_untouched() {
    let lab = conflicted_lab();
    let before = git(&lab.main, &["rev-parse", "HEAD"]);
    let bytes = std::fs::read(lab.main.join("src/a.rs")).unwrap();
    let agent = lab.missions.store.agent(&lab.id).unwrap().unwrap();
    lab.missions.merge_choice(WS, &agent, "mine").unwrap();
    assert_eq!(lab.state(), "owner");
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD"]), before);
    assert_eq!(std::fs::read(lab.main.join("src/a.rs")).unwrap(), bytes);
}

/// The address of a server that takes one question and says nothing. Each
/// connection it gets comes back, and stays open until it is dropped.
fn server_that_never_answers() -> (String, std::sync::mpsc::Receiver<std::net::TcpStream>) {
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("git://{}/slow.git", server.local_addr().unwrap());
    let (sender, asked) = std::sync::mpsc::channel();
    std::thread::spawn(move || server.accept().map(|(connection, _)| sender.send(connection)));
    (address, asked)
}

#[test]
fn n10_g4_fetch_timeout_is_bounded_and_keeps_owner_head() {
    let r = repo("fetch-timeout");
    let (address, asked) = server_that_never_answers();
    git(&r.main, &["remote", "set-url", "origin", &address]);
    let before = git(&r.main, &["rev-parse", "HEAD"]);
    let started = std::time::Instant::now();
    let result = crate::remote::prepare_with_timeout(&r.main, true, Duration::from_secs(1));
    assert_eq!(result["fetch"], "failed");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert!(asked.try_recv().is_ok(), "the server must have been asked before the time was up");
    assert_eq!(git(&r.main, &["rev-parse", "HEAD"]), before);
}

#[test]
fn n10_g4_tools_catalog_matches_executable_tools() {
    let catalog: serde_json::Value = serde_json::from_str(include_str!(
        "../../codevalanche-claude-permission-bridge/src/catalog.json"
    ))
    .unwrap();
    let names: Vec<_> = catalog["missions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, crate::tools::NAMES);
    assert!(crate::tools::NEVER_REPLAYED_TOOLS.contains(&"missions_pr_status"));
}

#[test]
fn n10_g4_review_slow_fetch_does_not_block_stop_of_another_agent() {
    let r = repo("fetch-controls");
    let world = std::sync::Arc::new(std::mem::ManuallyDrop::new(crate::n10_g1a_tests::world(
        &r.main,
    )));
    world.start_plain("already-running", 1);
    let running = world.agents().remove(0).agent_id;
    let (address, asked) = server_that_never_answers();
    git(&r.main, &["remote", "set-url", "origin", &address]);
    world
        .missions
        .store
        .update_project(WS, |p| {
            p.settings.fetch_before_start = true;
            Ok(())
        })
        .unwrap();
    let other = world.clone();
    let thread = std::thread::spawn(move || other.start_isolated("slow-new-agent", 1));
    let connection = asked.recv_timeout(Duration::from_secs(15));
    let still_waits = !thread.is_finished();
    let began = std::time::Instant::now();
    let stopped = world.missions.stop_agent(WS, &running, false);
    let elapsed = began.elapsed();
    let seen = connection.is_ok();
    drop(connection);
    thread.join().unwrap();
    assert!(seen && still_waits, "the slow fetch must really be in progress");
    stopped.unwrap();
    assert!(
        elapsed < Duration::from_secs(1),
        "Stop was held by another agent's network fetch for {elapsed:?}"
    );
}

#[test]
fn n10_g4_review_askpass_is_never_executed() {
    use std::io::Write;
    use std::process::Stdio;
    let r = repo("askpass");
    let global = r.root.join("empty-global-config");
    std::fs::write(&global, "").unwrap();
    git(&r.main, &["config", "core.askPass", "echo"]);
    let lookup = |override_after: bool| {
        let mut cmd = Command::new("git");
        cmd.args(["-c", "credential.helper=", "credential", "fill"])
            .current_dir(&r.main)
            .env("GIT_CONFIG_GLOBAL", &global)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ASKPASS", "echo")
            .env("SSH_ASKPASS", "echo")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::remote::noninteractive(&mut cmd);
        if override_after {
            cmd.env("GIT_ASKPASS", "echo").env("SSH_ASKPASS", "echo");
        }
        let mut child = cmd.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"protocol=https\nhost=g4-askpass.invalid\n\n")
            .unwrap();
        child.wait_with_output().unwrap()
    };
    // No network or real credentials: echo returns the literal Git prompt.
    let control = lookup(true);
    assert!(
        control.status.success(),
        "positive control must execute askpass"
    );
    assert!(String::from_utf8_lossy(&control.stdout).contains("password=Password"));
    let out = lookup(false);
    assert!(
        !out.status.success(),
        "noninteractive lookup must not obtain credentials from configured askpass"
    );
    assert!(!String::from_utf8_lossy(&out.stdout).contains("password="));
}

#[test]
fn n10_g4_review_publication_keeps_push_repository_and_explicit_gh_target() {
    let r = repo("pr-repository");
    git(
        &r.main,
        &[
            "config",
            "remote.origin.pushurl",
            "git@publish.example:team/project.git",
        ],
    );
    git(
        &r.main,
        &[
            "config",
            "remote.unrelated.url",
            "https://default.example/other/repo.git",
        ],
    );
    git(&r.main, &["config", "remote.unrelated.gh-resolved", "base"]);
    let world = std::mem::ManuallyDrop::new(crate::n10_g1a_tests::world(&r.main));
    world.start_isolated("publish-target", 1);
    let agent = world.agents().remove(0);
    let id = agent.agent_id.clone();
    let sha = git(&r.main, &["rev-parse", "HEAD"]);
    world
        .missions
        .store
        .update_project(WS, move |p| {
            p.settings.agent_merges.get_mut(&id).unwrap()["candidate"] = json!({"commit":sha});
            Ok(())
        })
        .unwrap();
    let request = world
        .missions
        .request_pr(WS, &agent.agent_id, "Draft", "Body")
        .unwrap();
    assert_eq!(
        request["request"]["repository"],
        "publish.example/team/project"
    );
    let project = world.missions.project_of(WS).unwrap();
    assert_eq!(
        project.settings.agent_merges[&agent.agent_id]["publication"]["repository"],
        "publish.example/team/project"
    );
    let cmd =
        crate::remote::pr_command(&r.main, "publish.example/team/project", "cv/recorded-head");
    let args: Vec<_> = cmd.get_args().map(|s| s.to_str().unwrap()).collect();
    assert!(
        args.windows(2)
            .any(|a| a == ["--repo", "publish.example/team/project"]),
        "{args:?}"
    );
    assert!(args.contains(&"cv/recorded-head"));
}

#[test]
fn n10_g4_10_open_pr_uses_native_agent_without_new_card() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, fake) = setup(&dir);
    let answer = start(&m, "pr-native", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    let saved = id.clone();
    m.store.update_project(WS, move |p| { p.settings.agent_merges.insert(saved.clone(), json!({"candidate":{"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"remote":{"remote":"origin"}})); Ok(()) }).unwrap();
    let answer = m.request_pr(WS, &id, "Draft title", "PR body").unwrap();
    assert_eq!(answer["executor"], "native_agent");
    assert_eq!(answer["requested"], true);
    assert_eq!(
        answer["request"]["candidateCommit"],
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    );
    assert_eq!(answer["request"]["draft"], true);
    assert!(answer["request"]["branch"]
        .as_str()
        .unwrap()
        .starts_with("cv/"));
    assert_eq!(fake.w().pr_reads, 0);
    // A request isn't a succeeded push or PR; no external result is invented.
    assert!(answer.get("succeeded").is_none());
}

#[test]
fn n10_g4_12_native_pr_request_is_draft_and_no_gh_has_a_link_fallback() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, fake) = setup(&dir);
    let answer = start(&m, "pr-draft", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    let key = id.clone();
    m.store
        .update_project(WS, move |p| {
            p.settings.agent_merges.insert(
                key.clone(),
                json!({"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}),
            );
            Ok(())
        })
        .unwrap();
    m.request_pr(WS, &id, "Draft title", "PR body").unwrap();
    // Standard message delivery is pending while the native agent works.
    let queued = m.store.pending_inbox(WS, &id).unwrap();
    let words = queued
        .iter()
        .map(|i| i.body.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(words.contains("gh pr create --draft"));
    assert!(words.contains("PR creation link"));
    assert!(!words.contains("--force"));
    assert!(fake.w().cancels.is_empty());
}

#[test]
fn n10_g4_14_pr_status_red_is_decide_and_never_polled() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, fake) = setup(&dir);
    let answer = start(&m, "pr-status", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap();
    assert_eq!(
        m.read_pr_status(WS, id).unwrap()["status"]["available"],
        false
    );
    assert_eq!(
        fake.w().pr_reads,
        0,
        "unknown publication must not guess gh default"
    );
    let saved = id.to_owned();
    m.store
        .update_project(WS, move |p| {
            p.settings.agent_merges.insert(
                saved,
                json!({"publication": {
                    "repository":"publish.example/team/project", "branch":"cv/recorded-head",
                    "candidateCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                }}),
            );
            Ok(())
        })
        .unwrap();
    let red = crate::remote::classify_pr(
        json!({"number":7,"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","statusCheckRollup":[{"conclusion":"FAILURE"}]}),
    );
    assert_eq!(red["decision"], true);
    fake.w().pr_answer = red;
    m.tick(WS).unwrap();
    assert_eq!(fake.w().pr_reads, 0);
    let status = m.read_pr_status(WS, id).unwrap();
    assert_eq!(status["status"]["decision"], true);
    assert_eq!(status["status"]["candidateMatches"], true);
    assert_eq!(fake.w().pr_reads, 1);
    assert_eq!(
        fake.w().pr_targets[0],
        (
            "publish.example/team/project".into(),
            "cv/recorded-head".into()
        )
    );
    assert!(m
        .store
        .pending_inbox(WS, crate::model::COORDINATOR)
        .unwrap()
        .iter()
        .any(|i| i.kind.starts_with("decide:pr:")));
    fake.w().pr_answer = json!({"available":false});
    assert_eq!(
        m.read_pr_status(WS, id).unwrap()["status"]["available"],
        false
    );
    assert_eq!(fake.w().pr_reads, 2);
    assert_eq!(
        crate::remote::classify_pr(json!({"statusCheckRollup":[{"conclusion":"SUCCESS"}]}))
            ["decision"],
        false
    );
}

#[test]
fn n10_g4_15_native_publication_request_never_forces_and_has_no_app_push() {
    let r = repo("no-app-push");
    let before = git(&r.bare, &["rev-parse", "refs/heads/main"]);
    commit(&r.main, "local.txt", "local only\n");
    let _ = crate::remote::prepare(&r.main, true);
    assert_eq!(git(&r.bare, &["rev-parse", "refs/heads/main"]), before);
    assert_eq!(crate::remote::FETCH_TIMEOUT, Duration::from_secs(60));
}

#[test]
fn n10_g4_repository_identity_uses_host_owner_repo_without_credentials() {
    for (url, expected) in [
        (
            "git@github.com:team/project.git",
            Some("github.com/team/project"),
        ),
        (
            "https://user:secret@publish.example/team/project.git?token=secret",
            Some("publish.example/team/project"),
        ),
        (
            "ssh://git@publish.example:2222/team/project.git",
            Some("publish.example:2222/team/project"),
        ),
        (
            "https://publish.example/team/project/",
            Some("publish.example/team/project"),
        ),
        ("C:/local/remote.git", None),
        ("file:///local/remote.git", None),
        ("https://publish.example/team/../project", None),
        ("https://publish.example/team/repo with spaces", None),
    ] {
        assert_eq!(
            crate::remote::repository_from_url(url).as_deref(),
            expected,
            "{url}"
        );
    }
}

/// A6 + G4.1: the agent itself reads, in its own header, that its base is
/// behind the remote, and that a failed fetch may leave the base old.
fn agent_header_of(world: &crate::n10_g1a_tests::World, agent: &str) -> String {
    world.missions.store.watch_value(WS, &format!("agent-header:{agent}")).unwrap().unwrap_or_default()
}

#[test]
fn n10_g4_16_agent_header_says_base_is_behind() {
    let r = repo("header-behind");
    advance_remote(&r);
    let world = std::mem::ManuallyDrop::new(crate::n10_g1a_tests::world(&r.main));
    world.missions.store.update_project(WS, |p| { p.settings.fetch_before_start = true; Ok(()) }).unwrap();
    world.start_isolated("header-behind-agent", 1);
    let agent = world.agents().remove(0);
    let header = agent_header_of(&world, &agent.agent_id);
    assert!(header.contains("2 commits behind origin/main"), "{header}");
    assert!(header.contains("did not pull"), "{header}");
    assert!(header.chars().count() <= crate::text::HEADER_FIXED_MAX_CHARS);
}

#[test]
fn n10_g4_17_agent_header_says_fetch_failed() {
    let r = repo("header-offline");
    git(&r.main, &["remote", "set-url", "origin", r.root.join("missing.git").to_str().unwrap()]);
    let world = std::mem::ManuallyDrop::new(crate::n10_g1a_tests::world(&r.main));
    world.missions.store.update_project(WS, |p| { p.settings.fetch_before_start = true; Ok(()) }).unwrap();
    world.start_isolated("header-offline-agent", 1);
    let agent = world.agents().remove(0);
    let header = agent_header_of(&world, &agent.agent_id);
    assert!(header.contains("may be old: fetching from the remote failed"), "{header}");
}

#[test]
fn n10_g4_18_agent_header_quiet_when_level_or_unknown() {
    let r = repo("header-level");
    let world = std::mem::ManuallyDrop::new(crate::n10_g1a_tests::world(&r.main));
    world.missions.store.update_project(WS, |p| { p.settings.fetch_before_start = true; Ok(()) }).unwrap();
    world.start_isolated("header-level-agent", 1);
    let agent = world.agents().remove(0);
    let header = agent_header_of(&world, &agent.agent_id);
    assert!(!header.contains("behind") && !header.contains("may be old"), "{header}");
}

fn orphaned(m: &crate::Missions) -> Vec<String> {
    m.store.read(|c| {
        let mut st = c.prepare("SELECT kind FROM missions_inbox WHERE delivered_run_id = 'orphan'")?;
        let rows = st.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect()
    }).unwrap()
}

/// The same pattern as zone: and check: (proba 11): a G4 note heading the
/// Coordinator's wake names its agent, so it is never dropped unread.
#[test]
fn n10_g4_19_red_checks_note_heading_a_wake_is_not_dropped() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, fake) = setup(&dir);
    let answer = start(&m, "pr-wake", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    let saved = id.clone();
    m.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(saved, json!({"publication": {"repository":"publish.example/team/project", "branch":"cv/x",
            "candidateCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}));
        Ok(())
    }).unwrap();
    fake.w().pr_answer = crate::remote::classify_pr(json!({"number":7,"statusCheckRollup":[{"conclusion":"FAILURE"}]}));
    m.read_pr_status(WS, &id).unwrap();
    for _ in 0..3 {
        fake.advance_for_tests(60_000);
        m.tick(WS).unwrap();
    }
    assert!(orphaned(&m).is_empty(), "dropped unread: {:?}", orphaned(&m));
}

/// Mandate G4.6 under the native rule: the app does not push; it records
/// the exact request (remote, `cv/` branch, candidate commit) the agent's
/// own CLI carries out in its permission mode.
#[test]
fn n10_g4_11_open_pr_records_candidate_remote_and_branch() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, fake) = setup(&dir);
    let answer = start(&m, "pr-record", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    let saved = id.clone();
    m.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(saved, json!({"candidate":{"commit":"cccccccccccccccccccccccccccccccccccccccc"},"remote":{"remote":"upstream"}}));
        Ok(())
    }).unwrap();
    m.request_pr(WS, &id, "Draft title", "PR body").unwrap();
    let p = m.project_of(WS).unwrap();
    let publication = &p.settings.agent_merges[&id]["publication"];
    assert_eq!(publication["candidateCommit"], "cccccccccccccccccccccccccccccccccccccccc");
    assert_eq!(publication["remote"], "upstream");
    assert!(publication["branch"].as_str().unwrap().starts_with("cv/"));
    let words = m.store.pending_inbox(WS, &id).unwrap().iter().map(|i| i.body.clone()).collect::<Vec<_>>().join("\n");
    assert!(words.contains("cccccccccccccccccccccccccccccccccccccccc") && words.contains("upstream"), "{words}");
    assert!(words.contains("native CLI and its current permissions"), "{words}");
    assert!(fake.w().cancels.is_empty());
}

/// Mandate G4.6 without gh: the agent is asked for the push and a PR link
/// made from the real remote, never a claimed PR.
#[test]
fn n10_g4_13_no_gh_asks_for_push_and_link() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, _fake) = setup(&dir);
    let answer = start(&m, "pr-nogh", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    let saved = id.clone();
    m.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(saved, json!({"commit":"dddddddddddddddddddddddddddddddddddddddd"}));
        Ok(())
    }).unwrap();
    let answer = m.request_pr(WS, &id, "Draft title", "PR body").unwrap();
    assert!(answer.get("succeeded").is_none() && answer.get("url").is_none(), "{answer}");
    let words = m.store.pending_inbox(WS, &id).unwrap().iter().map(|i| i.body.clone()).collect::<Vec<_>>().join("\n");
    assert!(words.contains("Without gh, report the successful push and a PR creation link"), "{words}");
    assert!(words.contains("Push it without force"), "{words}");
}

/// RV4 G4-a: the app's fetch runs no hook of the owner's repository and
/// starts no automatic maintenance (gc, repack); remote refs still update.
#[test]
fn n10_g4_20_fetch_runs_no_owner_hook_and_no_auto_maintenance() {
    let r = repo("fetch-quiet");
    advance_remote(&r);
    let hooks = r.root.join("owner-hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let marker = r.root.join("hook-ran.txt");
    let hook = hooks.join("reference-transaction");
    std::fs::write(&hook, format!("#!/bin/sh\necho ran >> '{}'\n", marker.display().to_string().replace('\\', "/"))).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    git(&r.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    // Control: the hook does run for an ordinary ref change.
    git(&r.main, &["update-ref", "refs/g4/control", "HEAD"]);
    assert!(marker.exists(), "the control hook must run");
    std::fs::remove_file(&marker).unwrap();
    // Git's upkeep starts by itself with these settings: two loose objects in
    // its sample folder are more than one.
    git(&r.main, &["config", "gc.auto", "1"]);
    git(&r.main, &["config", "maintenance.auto", "true"]);
    git(&r.main, &["config", "gc.autoDetach", "false"]);
    for text in ["loose 11\n", "loose 258\n"] {
        std::fs::write(r.root.join("loose"), text).unwrap();
        assert!(git(&r.main, &["hash-object", "-w", "--no-filters", r.root.join("loose").to_str().unwrap()]).starts_with("17"));
    }
    let packs = || {
        std::fs::read_dir(r.main.join(".git/objects/pack")).unwrap()
            .filter(|e| e.as_ref().unwrap().path().extension().is_some_and(|x| x == "pack")).count()
    };
    let packed = packs();
    let status = crate::remote::prepare(&r.main, true);
    assert_eq!(status["fetch"], "succeeded", "{status}");
    assert_eq!(git(&r.main, &["rev-parse", "refs/remotes/origin/main"]), git(&r.actor, &["rev-parse", "HEAD"]));
    assert!(!marker.exists(), "the owner's hook ran during the app's fetch");
    assert_eq!(packs(), packed, "the app's fetch started Git's upkeep");
    git(&r.main, &["-c", &format!("core.hooksPath={}", codevalanche_platform::NULL_DEVICE), "gc", "--auto", "--quiet"]);
    assert!(packs() > packed, "the control upkeep must have something to do");
}

/// A project that came with its `.git` can name the program that reaches the
/// server. Fetching before an agent starts must not start it.
#[test]
fn a_fetch_before_an_agent_starts_no_program_the_project_names() {
    for (setting, address) in [("core.sshCommand", Some("ssh://127.0.0.1:1/x.git")), ("remote.origin.uploadpack", None)] {
        let r = repo("fetch-program");
        let marker = r.root.join("started");
        let plant = format!("echo x >> '{}'; exit 1 #", marker.display().to_string().replace('\\', "/"));
        git(&r.main, &["config", setting, &plant]);
        if let Some(address) = address {
            git(&r.main, &["remote", "set-url", "origin", address]);
        }
        let status = crate::remote::prepare(&r.main, true);
        assert!(!marker.exists(), "{setting}: the planted program ran");
        assert_eq!(status["fetch"], "failed", "{setting}: {status}");
        let plain = Command::new("git").current_dir(&r.main).args(["fetch", "origin"]).output().unwrap();
        assert!(!plain.status.success() && marker.exists(), "{setting}: the fixture's program never runs");
    }
}

/// A private server, a proxy or a company address is often known only to the
/// person's own Git. They are used as long as the project adds nothing.
#[test]
fn a_fetch_before_an_agent_uses_the_persons_git_settings_in_a_usual_project() {
    let r = repo("fetch-own-settings");
    let real = git(&r.main, &["remote", "get-url", "origin"]).replace('\\', "/");
    git(&r.main, &["remote", "set-url", "origin", "https://private.invalid/app.git"]);
    let own = r.root.join("own.gitconfig");
    std::fs::write(&own, format!("[url \"{real}\"]\n\tinsteadOf = https://private.invalid/app.git\n")).unwrap();
    std::fs::write(r.actor.join("newer.txt"), "newer\n").unwrap();
    git(&r.actor, &["add", "newer.txt"]);
    git(&r.actor, &["commit", "-qm", "newer"]);
    git(&r.actor, &["push", "-q", "origin", "HEAD:main"]);
    let (theirs, here) = (git(&r.actor, &["rev-parse", "HEAD"]), || git(&r.main, &["rev-parse", "refs/remotes/origin/main"]));
    assert_ne!(here(), theirs);
    // As husky leaves it: a folder of hooks, which this fetch does not run.
    let (hooks, marker) = (r.root.join("hooks"), r.root.join("hook-ran"));
    std::fs::create_dir(&hooks).unwrap();
    let hook = hooks.join("reference-transaction");
    std::fs::write(&hook, format!("#!/bin/sh\necho x >> '{}'\n", marker.display().to_string().replace('\\', "/"))).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    git(&r.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    assert!(crate::remote::only_usual_settings(&r.main));
    let done = crate::remote::owners_fetch(&r.main, "origin").env("GIT_CONFIG_GLOBAL", &own).output().unwrap();
    assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
    assert_eq!(here(), theirs);
    assert!(!marker.exists(), "the project's hook ran");
    git(&r.main, &["update-ref", "refs/g4/control", "HEAD"]);
    assert!(marker.exists(), "the control hook must run");
}

/// Anything that names a program, another address or another connection, and
/// anything unknown, gives the fetch without the person's settings.
#[test]
fn a_project_with_other_settings_never_gets_the_persons_logins() {
    let r = repo("fetch-other-settings");
    assert!(crate::remote::only_usual_settings(&r.main));
    let more = r.root.join("more.gitconfig");
    std::fs::write(&more, "").unwrap();
    for key in [
        "core.sshCommand", "core.gitProxy", "core.askPass", "core.alternateRefsCommand", "remote.origin.uploadpack", "remote.origin.vcs",
        "remote.origin.proxy", "remote.origin.promisor", "http.proxy", "http.https://private.invalid/.sslVerify", "http.sslCAInfo",
        "credential.helper", "credential.https://private.invalid.helper", "url.https://other.invalid/.insteadOf", "include.path",
        "includeIf.onbranch:main.path", "hook.a.command", "extensions.partialClone", "fetch.unknown", "somethingNew.x",
    ] {
        git(&r.main, &["config", key, more.to_str().unwrap()]);
        assert!(!crate::remote::only_usual_settings(&r.main), "{key}");
        git(&r.main, &["config", "--unset", key]);
        assert!(crate::remote::only_usual_settings(&r.main), "{key} stays");
    }
    assert!(!crate::remote::only_usual_settings(&r.root.join("no-such-folder")));
}

/// The questions around it ask no server for a commit that is missing here.
#[test]
fn reading_the_branches_never_reaches_a_server() {
    let cmd = crate::remote::reading(Path::new("."), &["rev-parse", "HEAD"]);
    let given = |name: &str| cmd.get_envs().find(|(k, _)| *k == name).and_then(|(_, v)| v).map(|v| v.to_string_lossy().into_owned());
    assert_eq!(given("GIT_ALLOW_PROTOCOL").as_deref(), Some("none"));
    assert_eq!(given("GIT_NO_LAZY_FETCH").as_deref(), Some("1"));
}

/// The Coordinator reads the checks again when a note tells it they failed:
/// a note at each read would wake it for ever on the same red checks.
#[test]
fn n10_g4_21_the_same_red_checks_are_told_once() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", crate::Phase::Running, "", 1);
    let answer = start(&m, "pr-once", 1);
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    let saved = id.clone();
    m.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(saved, json!({"publication": {"repository":"publish.example/team/project", "branch":"cv/x"}}));
        Ok(())
    }).unwrap();
    let checks = |head: &str, conclusion: &str| {
        fake.w().pr_answer = crate::remote::classify_pr(json!({"number":7,"headRefOid":head,"statusCheckRollup":[{"conclusion":conclusion}]}));
        m.read_pr_status(WS, &id).unwrap();
        m.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().iter().filter(|i| i.kind.starts_with("decide:pr:")).count()
    };
    assert_eq!(checks("a", "FAILURE"), 1);
    assert_eq!(checks("a", "FAILURE"), 1, "the same red checks");
    fake.w().pr_answer = json!({"available": false});
    m.read_pr_status(WS, &id).unwrap();
    assert_eq!(checks("a", "FAILURE"), 1, "GitHub did not answer in between");
    assert_eq!(checks("b", "FAILURE"), 2, "another commit");
    assert_eq!(checks("b", "SUCCESS"), 2);
    assert_eq!(checks("b", "FAILURE"), 3, "red again after green");
}

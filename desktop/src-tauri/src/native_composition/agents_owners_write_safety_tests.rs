use super::*;
use std::process::Command;

fn sh_git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false"])
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(status.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&status.stderr));
}

fn repo() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    sh_git(&root, &["init", "-q"]);
    (dir, root)
}

fn write(root: &Path, rel: &str, bytes: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

/// Moves a file's mtime so a same-size rewrite is visible on coarse clocks.
fn touch_later(path: &Path) {
    let file = std::fs::File::options().write(true).open(path).unwrap();
    let later = std::fs::metadata(path).unwrap().modified().unwrap() + Duration::from_secs(5);
    file.set_modified(later).unwrap();
}

const UNOBSERVED: &str = r#"{"format":"codevalanche.external_agent.workspace_write_safety.v1","baselineCaptured":false,"headMovedDuringRun":false,"createdPaths":[],"rewrittenPaths":[],"restoredEmptiedPaths":[],"unrestoredEmptiedPaths":[],"deletedPaths":[],"deletedTrackedPaths":[],"unobservedIgnoredPaths":[]}"#;

#[test]
fn a_folder_outside_any_repository_is_unobserved() {
    let dir = tempfile::tempdir().unwrap();
    assert!(begin(dir.path()).is_none());
    capture_for_run("run_outside", dir.path());
    assert_eq!(finish_for_run("run_outside").to_string(), UNOBSERVED);
    // A run nobody captured is unobserved too, never "no changes".
    assert_eq!(finish_for_run("run_never_captured").to_string(), UNOBSERVED);
}

#[test]
fn a_quiet_turn_is_observed_with_every_list_empty() {
    let (_d, root) = repo();
    write(&root, "a.txt", "one");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "init"]);
    let baseline = begin(&root).unwrap();
    assert_eq!(
        finish(&baseline).to_string(),
        r#"{"format":"codevalanche.external_agent.workspace_write_safety.v1","baselineCaptured":true,"headMovedDuringRun":false,"createdPaths":[],"rewrittenPaths":[],"restoredEmptiedPaths":[],"unrestoredEmptiedPaths":[],"deletedPaths":[],"deletedTrackedPaths":[],"unobservedIgnoredPaths":[]}"#
    );
}

#[test]
fn every_fact_the_incumbent_reports_is_reported_in_its_order() {
    let (_d, root) = repo();
    write(&root, ".gitignore", "dist/\n*.log\n");
    write(&root, "tracked.txt", "tracked bytes");
    write(&root, "gone_tracked.txt", "x");
    write(&root, "dirty.txt", "dirty base");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "init"]);
    write(&root, "dirty.txt", "dirty before the turn");
    write(&root, "page.html", "untracked page");
    write(&root, "rewrite.html", "same");
    write(&root, "remove.html", "doomed");
    write(&root, "run.log", "log");
    write(&root, "dist/bundle.js", "x");
    let baseline = begin(&root).unwrap();
    // The turn.
    write(&root, "new.txt", "created");
    write(&root, "tracked.txt", "");
    write(&root, "dirty.txt", "");
    write(&root, "page.html", "");
    write(&root, "rewrite.html", "SAME");
    touch_later(&root.join("rewrite.html"));
    std::fs::remove_file(root.join("remove.html")).unwrap();
    std::fs::remove_file(root.join("gone_tracked.txt")).unwrap();
    let report = finish(&baseline).to_string();
    assert_eq!(
        report,
        r#"{"format":"codevalanche.external_agent.workspace_write_safety.v1","baselineCaptured":true,"headMovedDuringRun":false,"createdPaths":["new.txt"],"rewrittenPaths":["rewrite.html"],"restoredEmptiedPaths":[{"path":"tracked.txt","restoredBytes":13}],"unrestoredEmptiedPaths":[{"path":"page.html","reason":"never_committed"},{"path":"dirty.txt","reason":"unsaved_changes_before_run"}],"deletedPaths":["remove.html"],"deletedTrackedPaths":["gone_tracked.txt"],"unobservedIgnoredPaths":["dist/"]}"#
    );
    // Put back from the index, binary-exact.
    assert_eq!(std::fs::read_to_string(root.join("tracked.txt")).unwrap(), "tracked bytes");
}

#[test]
fn a_commit_during_the_turn_moves_head_and_a_staged_then_deleted_file_is_deleted() {
    let (_d, root) = repo();
    write(&root, "a.txt", "a");
    write(&root, "staged.html", "page");
    let baseline = begin(&root).unwrap();
    assert!(baseline.head_before.is_none());
    sh_git(&root, &["add", "a.txt", "staged.html"]);
    std::fs::remove_file(root.join("staged.html")).unwrap();
    sh_git(&root, &["commit", "-qm", "turn", "--", "a.txt"]);
    let report = finish(&baseline);
    assert_eq!(report["headMovedDuringRun"], true);
    assert_eq!(report["deletedPaths"], json!(["staged.html"]));
    assert_eq!(report["deletedTrackedPaths"], json!([]));
}

#[test]
fn a_nested_workspace_reports_workspace_relative_paths_and_ignores_siblings() {
    let (_d, root) = repo();
    write(&root, "README.md", "r");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "init"]);
    let workspace = root.join("apps/tetris");
    write(&workspace, "index.html", "<html>");
    let baseline = begin(&workspace).unwrap();
    assert_eq!(baseline.anchor.prefix, "apps/tetris/");
    write(&workspace, "game.js", "go");
    write(&root, "sibling.txt", "not ours");
    let report = finish(&baseline);
    assert_eq!(report["createdPaths"], json!(["game.js"]));
}

#[test]
fn a_detached_head_is_captured_from_a_nested_workspace() {
    let (_dir, root) = repo();
    sh_git(&root, &["commit", "--allow-empty", "-qm", "base"]);
    sh_git(&root, &["switch", "--detach", "--quiet"]);
    write(&root, "nested/file.txt", "workspace");

    let baseline = begin(&root.join("nested")).unwrap();
    assert_eq!(baseline.anchor.prefix, "nested/");
    assert_eq!(baseline.head_before, read_head(&baseline.anchor.repository_root));
    assert!(baseline.head_before.is_some());
}

#[test]
fn an_unborn_nested_workspace_keeps_the_legacy_head_lookup_at_the_root() {
    let (_dir, root) = repo();
    write(&root, "nested/staged.txt", "file prepared for the first commit");
    sh_git(&root, &["add", "--", "nested/staged.txt"]);
    let nested = root.join("nested");
    let baseline = begin(&nested).unwrap();
    assert_eq!(baseline.anchor.prefix, "nested/");
    assert_eq!(baseline.head_before, None);

    write(&root, "HEAD", "a worktree path");
    let baseline = begin(&nested).unwrap();
    assert_eq!(baseline.anchor.prefix, "nested/");
    assert_eq!(baseline.head_before.as_deref(), Some("HEAD"));
}

#[test]
fn an_ignored_workspace_is_unobserved() {
    let (_d, root) = repo();
    write(&root, ".gitignore", "apps/\n");
    write(&root, "apps/site/index.html", "x");
    assert!(begin(&root.join("apps/site")).is_none());
}

#[test]
fn capture_overlaps_launch_but_the_first_write_waits_for_the_baseline() {
    use std::{sync::mpsc, thread};

    let (_dir, root) = repo();
    write(&root, "dirty.txt", "committed");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "base"]);
    write(&root, "dirty.txt", "user edit before this turn");

    let run = "run_async_capture";
    let (capture_started, started) = mpsc::channel();
    let (allow_capture, ready_to_scan) = mpsc::channel();
    let (request_returned, returned) = mpsc::channel();
    let capture_root = root.clone();
    let launcher = thread::spawn(move || {
        capture_for_run_with(run, move || {
            capture_started.send(()).unwrap();
            ready_to_scan.recv().unwrap();
            begin(&capture_root)
        });
        request_returned.send(()).unwrap();
    });
    started.recv_timeout(Duration::from_secs(3)).unwrap();
    let launched_while_pending = returned.recv_timeout(Duration::from_millis(100)).is_ok();
    assert!(!wait_before_first_write(run, || true), "a cancelled launch does not wait or permit writes");

    let (at_barrier, waiting) = mpsc::channel();
    let (writer_finished, finished) = mpsc::channel();
    let write_root = root.clone();
    let writer = thread::spawn(move || {
        at_barrier.send(()).unwrap();
        assert!(wait_before_first_write(run, || false));
        write(&write_root, "new.txt", "made by the new turn");
        writer_finished.send(()).unwrap();
    });
    waiting.recv_timeout(Duration::from_secs(3)).unwrap();
    let wrote_before_capture = finished.recv_timeout(Duration::from_millis(100)).is_ok();
    allow_capture.send(()).unwrap();
    launcher.join().unwrap();
    writer.join().unwrap();

    let report = finish_for_run(run);
    assert!(launched_while_pending, "starting the capture must not hold suspended process creation");
    assert!(!wrote_before_capture, "the first write must wait for the captured baseline");
    assert_eq!(report["baselineCaptured"], true);
    assert_eq!(report["createdPaths"], json!(["new.txt"]));
    assert_eq!(std::fs::read_to_string(root.join("dirty.txt")).unwrap(), "user edit before this turn");
}

#[test]
fn the_first_capture_of_a_run_is_the_baseline() {
    let (_d, root) = repo();
    write(&root, "early.txt", "before the writer");
    capture_for_run("run_twice", &root);
    assert!(wait_before_first_write("run_twice", || false));
    write(&root, "later.txt", "written by the turn");
    // A second spawn of the same run must not move the baseline.
    capture_for_run("run_twice", &root);
    let report = finish_for_run("run_twice");
    assert_eq!(report["createdPaths"], json!(["later.txt"]));
    // Consumed: a second closure answers unobserved.
    assert_eq!(finish_for_run("run_twice").to_string(), UNOBSERVED);
}

#[cfg(windows)]
#[test]
#[ignore = "explicit benchmark on an isolated, large repository"]
fn large_windows_repository_baseline_overlaps_suspended_process_creation() {
    use crate::contained_process::create_contained_suspended_piped;
    use std::time::Instant;

    let root = PathBuf::from(std::env::var_os("CODEVALANCHE_B1_BENCH_REPO").unwrap());
    assert!(root.join("node_modules").is_dir());
    assert!(root.join("desktop/native/rust/target").is_dir());
    let windows = std::env::var_os("SystemRoot").unwrap();
    let executable = PathBuf::from(&windows).join("System32/whoami.exe");
    let environment = BTreeMap::from([("SystemRoot".to_owned(), windows.to_string_lossy().into_owned())]);

    for sample in 1..=5 {
        for parallel in if sample % 2 == 0 { [true, false] } else { [false, true] } {
            let run = format!("b1-large-repo-{sample}");
            let started = Instant::now();
            let baseline = if parallel {
                capture_for_run(&run, &root);
                None
            } else {
                Some(begin(&root).expect("baseline of the real repository"))
            };
            let before_create = started.elapsed();
            let mut child = create_contained_suspended_piped(&executable, &[], &root, &environment).unwrap().child;
            let created = started.elapsed();
            if parallel {
                assert!(wait_before_first_write(&run, || false));
            }
            child.resume().unwrap();
            let released = started.elapsed();
            child.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();
            if let Some(baseline) = baseline {
                assert_eq!(finish(&baseline)["baselineCaptured"], true);
            } else {
                assert_eq!(finish_for_run(&run)["baselineCaptured"], true);
            }
            println!("b1_sample={sample} parallel={parallel} before_create_us={} created_us={} released_us={}",
                before_create.as_micros(), created.as_micros(), released.as_micros());
        }
    }
}

#[test]
fn porcelain_parsing_consumes_the_original_path_of_a_rename() {
    let entries = parse_porcelain_z("R  new.txt\0old.txt\0?? a b.txt\0!! dist/\0 M x\0\0");
    assert_eq!(
        entries,
        vec![
            ("R ".to_string(), "new.txt".to_string()),
            ("??".to_string(), "a b.txt".to_string()),
            ("!!".to_string(), "dist/".to_string()),
            (" M".to_string(), "x".to_string()),
        ]
    );
}

#[test]
fn the_repo_relative_prefix_matches_the_incumbent() {
    assert_eq!(describe_repo_relative_prefix("C:/Repo", "c:\\repo\\").as_deref(), Some(""));
    assert_eq!(describe_repo_relative_prefix("/r", "/r/apps/x").as_deref(), Some("apps/x/"));
    assert_eq!(describe_repo_relative_prefix("/r", "/rx"), None);
    assert_eq!(describe_repo_relative_prefix("", "/r"), None);
}

#[test]
fn verbatim_windows_paths_share_the_same_repository_boundary() {
    for (repository, workspace, expected) in [
        ("C:/Repo", r"\\?\C:\Repo", Some("")),
        ("C:/Repo", r"\\?\c:\repo\apps\game", Some("apps/game/")),
        (r"\\?\C:\Repo", "c:/repo/apps/game", Some("apps/game/")),
        ("//server/share/repo", r"\\?\UNC\SERVER\share\repo\apps\game", Some("apps/game/")),
        (r"\\?\UNC\server\share\repo", "//server/share/repo", Some("")),
        ("C:/Repo", r"\\?\C:\Repository\game", None),
        ("C:/Repo", r"\\?\D:\Repo", None),
        ("//server/share/repo", r"\\?\UNC\server\share\repository", None),
    ] {
        assert_eq!(
            describe_repo_relative_prefix(repository, workspace).as_deref(),
            expected,
            "repository={repository:?}, workspace={workspace:?}"
        );
    }
}

#[test]
fn a_canonical_workspace_matches_the_actual_git_repository_anchor() {
    let (_dir, workspace) = repo();
    let repository = codevalanche_projects::git::run_with_timeout(
        &workspace,
        &["rev-parse", "--show-toplevel"],
        GIT_TIMEOUT,
    ).expect("Git must report the synthetic repository root");
    assert_eq!(
        describe_repo_relative_prefix(&repository, &workspace.to_string_lossy()),
        Some(String::new()),
        "Git root={repository:?}, canonical workspace={workspace:?}"
    );
}

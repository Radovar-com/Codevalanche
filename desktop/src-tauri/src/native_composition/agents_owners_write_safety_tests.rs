use super::*;
use super::fill::{fill_if_still_empty, observe, put_back};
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

/// `*.dat` has a filter in the attributes. The project names its programs, or
/// nobody does, as the app sees it when only the person's settings do. Returns
/// what the file holds after a turn that empties it, and what the report says.
/// The files are committed before the filter is named: the setup starts none.
fn emptied(named: Option<&str>, file: &str, committed: bool, turn: impl Fn(&Path)) -> (String, String) {
    let (_dir, root) = repo();
    sh_git(&root, &["config", "core.autocrlf", "false"]);
    write(&root, ".gitattributes", &format!("*.dat filter={}\n", named.unwrap_or("shape")));
    for file in [".gitattributes", "a.dat", "a.txt"] {
        if file != ".gitattributes" {
            write(&root, file, "as stored\n");
        }
        // Older than the index, so Git needs no second look at the content.
        let old = std::time::SystemTime::now() - Duration::from_secs(86_400);
        std::fs::File::options().write(true).open(root.join(file)).unwrap().set_modified(old).unwrap();
    }
    if committed {
        sh_git(&root, &["add", "."]);
        sh_git(&root, &["commit", "-qm", "base"]);
    }
    let started = root.join(".git/started");
    if let Some(name) = named {
        for key in ["clean", "smudge"] {
            sh_git(&root, &["config", &format!("filter.{name}.{key}"), "echo x >> \"$(git rev-parse --git-dir)/started\"; cat"]);
        }
        sh_git(&root, &["config", &format!("filter.{name}.required"), "true"]);
    }
    let baseline = begin(&root).unwrap();
    turn(&root);
    write(&root, file, "");
    let _ = std::fs::remove_file(&started);
    let report = finish(&baseline);
    assert!(!started.exists(), "a filter was started for {file}");
    let entry = |list: &str| report[list].as_array().unwrap().iter().find(|entry| entry["path"] == file).cloned();
    let said = match (entry("restoredEmptiedPaths"), entry("unrestoredEmptiedPaths")) {
        (Some(_), None) => "put back".to_owned(),
        (None, Some(entry)) => entry["reason"].as_str().unwrap().to_owned(),
        other => panic!("{other:?}"),
    };
    (std::fs::read_to_string(root.join(file)).unwrap(), said)
}

fn left_empty() -> (String, String) {
    (String::new(), "left_to_git".to_owned())
}

#[test]
fn an_emptied_file_without_a_filter_is_put_back_in_a_project_that_names_one() {
    for named in [None, Some("shape"), Some("lfs")] {
        assert_eq!(emptied(named, "a.txt", true, |_| {}), ("as stored\n".to_owned(), "put back".to_owned()), "{named:?}");
    }
}

#[test]
fn an_emptied_file_never_gets_the_stored_form_when_only_the_person_names_its_filter() {
    assert_eq!(emptied(None, "a.dat", true, |_| {}), left_empty());
}

#[test]
fn an_emptied_file_with_a_filter_of_the_project_is_left_to_git() {
    for named in ["shape", "lfs"] {
        assert_eq!(emptied(Some(named), "a.dat", true, |_| {}), left_empty(), "{named}");
    }
}

#[test]
fn a_filter_the_turn_plants_or_takes_away_leaves_the_emptied_file() {
    let plant = |root: &Path| write(root, ".gitattributes", "*.txt filter=shape\n");
    let take = |root: &Path| write(root, ".gitattributes", "");
    let stage = |root: &Path| {
        take(root);
        sh_git(root, &["add", ".gitattributes"]);
    };
    let commit = |root: &Path| {
        stage(root);
        sh_git(root, &["commit", "-qm", "turn"]);
    };
    let own = |root: &Path| write(root, ".git/info/attributes", "*.dat !filter\n");
    for named in [None, Some("shape")] {
        assert_eq!(emptied(named, "a.txt", true, plant), left_empty(), "planted");
        assert_eq!(emptied(named, "a.dat", true, take), left_empty(), "taken from the folder");
        assert_eq!(emptied(named, "a.dat", true, stage), left_empty(), "staged");
        assert_eq!(emptied(named, "a.dat", true, commit), left_empty(), "committed");
        assert_eq!(emptied(named, "a.dat", true, own), left_empty(), "the repository's own file");
    }
}

/// Git holds an older content here: the report must not hide what was lost.
#[test]
fn unsaved_changes_of_a_file_with_a_filter_are_reported_as_lost() {
    for named in [false, true] {
        let (_dir, root) = repo();
        write(&root, ".gitattributes", "*.dat filter=shape\n");
        write(&root, "a.dat", "as stored\n");
        sh_git(&root, &["add", "."]);
        sh_git(&root, &["commit", "-qm", "base"]);
        if named {
            sh_git(&root, &["config", "filter.shape.smudge", "cat"]);
        }
        write(&root, "a.dat", "changed before the run, never committed\n");
        let baseline = begin(&root).unwrap();
        write(&root, "a.dat", "");
        let report = finish(&baseline);
        assert_eq!(report["unrestoredEmptiedPaths"], json!([{"path": "a.dat", "reason": "unsaved_changes_before_run"}]), "{named}");
    }
}

#[test]
fn before_the_first_commit_an_emptied_file_is_put_back_when_no_filter_is_named() {
    let stage = |root: &Path| sh_git(root, &["add", "a.txt"]);
    assert_eq!(emptied(None, "a.txt", false, stage), ("as stored\n".to_owned(), "put back".to_owned()));
}

#[test]
fn before_the_first_commit_an_emptied_file_is_left_when_a_filter_is_named() {
    let stage = |root: &Path| sh_git(root, &["add", "a.txt"]);
    assert_eq!(emptied(Some("shape"), "a.txt", false, stage), left_empty());
}

#[test]
fn an_old_git_that_cannot_ask_about_a_commit_leaves_only_what_a_named_filter_puts_in_doubt() {
    for (version, old) in [
        ("git version 2.25.1\n", true),
        ("git version 2.39.5 (Apple Git-154)\n", true),
        ("git version 2.40.0\n", false),
        ("git version 2.56.0.windows.4\n", false),
        ("git version 3.0.0\n", false),
        ("something else", false),
    ] {
        assert_eq!(too_old(version), old, "{version}");
    }
    let (_dir, root) = repo();
    write(&root, ".gitattributes", "*.dat filter=shape\n");
    write(&root, "a.txt", "text\n");
    write(&root, "a.dat", "data\n");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "base"]);
    let baseline = begin(&root).unwrap();
    let asks = |path: &str, commit: Option<&str>| uses_filter_since(&baseline.anchor, path, commit);
    assert_eq!(asks("a.txt", None), Some(false));
    assert_eq!(asks("a.dat", None), Some(true));
    // A question that was asked and failed is a doubt with or without a filter.
    assert_eq!(asks("a.txt", Some("no-such-commit")), None);
    sh_git(&root, &["config", "filter.shape.smudge", "cat"]);
    assert_eq!(asks("a.txt", None), None);
    assert_eq!(asks("a.dat", None), Some(true));
    assert_eq!(asks("a.txt", baseline.head_before.as_deref()), Some(false));
}

#[test]
fn an_edit_before_index_recovery_is_not_replaced() {
    let (_dir, root) = repo();
    write(&root, "note.txt", "original");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "base"]);
    let baseline = begin(&root).unwrap();
    write(&root, "note.txt", "");
    assert_eq!(file_stamp(&root.join("note.txt")).unwrap().unwrap().size, 0);
    let (observed, meta) = observe(&root.join("note.txt")).unwrap();
    write(&root, "note.txt", "human");
    let result = restore_from_index(&baseline.anchor, "note.txt", baseline.head_before.as_deref(),
        &observed, meta.modified().unwrap());
    assert_eq!(std::fs::read(root.join("note.txt")).unwrap(), b"human");
    assert_eq!(result, None);
}

#[test]
fn an_edit_or_replacement_while_git_works_is_preserved() {
    for replace in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "stage", "original");
        write(root, "note", "");
        let path = root.join("note");
        let observed = std::fs::File::open(&path).unwrap();
        let modified = observed.metadata().unwrap().modified().unwrap();
        if replace {
            std::fs::rename(&path, root.join("prior")).unwrap();
            write(root, "note", "");
            std::fs::File::options().write(true).open(&path).unwrap().set_modified(modified).unwrap();
        } else {
            write(root, "note", "human");
        }
        let mut staged = std::fs::File::open(root.join("stage")).unwrap();
        assert_eq!(fill_if_still_empty(&path, &observed, modified, &mut staged, 8), None);
        let expected = if replace { "" } else { "human" };
        assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
    }
}

#[test]
fn recovery_keeps_the_worktree_form_and_binary_bytes() {
    let (_dir, root) = repo();
    write(&root, ".gitattributes", "*.txt text eol=crlf\n*.bin -text\n");
    write(&root, "nested/a b.txt", "first\r\nsecond\r\n");
    let bytes = [0_u8, 255, 13, 10, 128, 0];
    std::fs::write(root.join("note.bin"), bytes).unwrap();
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "base"]);
    let baseline = begin(&root).unwrap();
    write(&root, "nested/a b.txt", "");
    write(&root, "note.bin", "");
    let report = finish(&baseline);
    assert_eq!(report["restoredEmptiedPaths"].as_array().unwrap().len(), 2);
    assert_eq!(std::fs::read(root.join("note.bin")).unwrap(), bytes);
    assert_eq!(std::fs::read(root.join("nested/a b.txt")).unwrap(), b"first\r\nsecond\r\n");
}

#[test]
fn source_read_failure_leaves_the_original_empty_file_in_place() {
    struct Fault(bool);
    impl std::io::Read for Fault {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.0 {
                return Err(std::io::Error::other("simulated source failure"));
            }
            self.0 = true;
            buf[..4].copy_from_slice(b"part");
            Ok(4)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("note");
    std::fs::write(&path, "").unwrap();
    let observed = std::fs::File::open(&path).unwrap();
    let id = codevalanche_contained_fs::hard_link::file_identity(&observed).unwrap();
    let modified = observed.metadata().unwrap().modified().unwrap();
    let mut broken = Fault(false);
    assert_eq!(fill_if_still_empty(&path, &observed, modified, &mut broken, 8), None);
    assert!(broken.0);
    assert_eq!(std::fs::read(&path).unwrap(), Vec::<u8>::new());
    let reopened = std::fs::File::open(&path).unwrap();
    assert_eq!(codevalanche_contained_fs::hard_link::file_identity(&reopened).unwrap(), id);
    let mut full = &b"complete"[..];
    assert_eq!(fill_if_still_empty(&path, &reopened, modified, &mut full, 8), Some(8));
    assert_eq!(std::fs::read(&path).unwrap(), b"complete");
}

#[test]
fn a_save_while_staging_wins_over_the_index_copy() {
    struct Save(PathBuf, bool);
    impl std::io::Read for Save {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.1 {
                return Ok(0);
            }
            self.1 = true;
            std::fs::write(&self.0, "human")?;
            buf[..4].copy_from_slice(b"from");
            Ok(4)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("note");
    std::fs::write(&path, "").unwrap();
    let observed = std::fs::File::open(&path).unwrap();
    let modified = observed.metadata().unwrap().modified().unwrap();
    let mut source = Save(path.clone(), false);
    assert_eq!(fill_if_still_empty(&path, &observed, modified, &mut source, 4), None);
    assert_eq!(std::fs::read(&path).unwrap(), b"human");
}

#[test]
fn a_short_write_is_not_repeated_or_reported_as_put_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("note");
    std::fs::write(&path, "").unwrap();
    // As the app opens it: Windows lets no file opened only for appending be emptied again.
    let mut file = std::fs::File::options().append(cfg!(not(windows))).write(true).read(true).open(&path).unwrap();
    let result = put_back(&path, &mut file, b"complete", |out, bytes| std::io::Write::write(out, &bytes[..4]));
    assert_eq!(result, None);
    assert!(std::fs::read(&path).unwrap().is_empty());
}

#[test]
fn oversized_and_incomplete_index_copies_are_refused_before_writing() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("note");
    std::fs::write(&path, "").unwrap();
    let (observed, meta) = observe(&path).unwrap();
    for len in [0, 3, 5, codevalanche_fs_atomic::FsLimits::DEFAULT.max_file_bytes + 1] {
        let mut bytes = &b"data"[..];
        let result = fill_if_still_empty(&path, &observed, meta.modified().unwrap(), &mut bytes, len);
        assert_eq!(result, None);
        assert!(std::fs::read(&path).unwrap().is_empty());
    }
}
/// One link or one unreadable file must not cost the report of the whole turn.
#[cfg(unix)]
#[test]
fn a_tracked_name_that_became_a_link_leaves_the_rest_of_the_report() {
    let (_d, root) = repo();
    write(&root, "a.txt", "one");
    write(&root, "b.txt", "two");
    write(&root, "empty.txt", "");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "init"]);
    let baseline = begin(&root).unwrap();
    std::fs::remove_file(root.join("a.txt")).unwrap();
    std::os::unix::fs::symlink("empty.txt", root.join("a.txt")).unwrap();
    write(&root, "b.txt", "");
    write(&root, "new.txt", "new");
    let report = finish(&baseline);
    assert_eq!(report["baselineCaptured"], true);
    assert_eq!(report["createdPaths"], json!(["new.txt"]));
    assert_eq!(report["restoredEmptiedPaths"], json!([{"path": "b.txt", "restoredBytes": 3}]));
    assert_eq!(report["unrestoredEmptiedPaths"], json!([{"path": "a.txt", "reason": "left_to_git"}]));
    assert_eq!(std::fs::read_link(root.join("a.txt")).unwrap(), Path::new("empty.txt"));
    assert!(std::fs::read(root.join("empty.txt")).unwrap().is_empty());
}

thread_local! {
    pub(super) static AFTER_FILTER_CHECK: std::cell::RefCell<Option<Box<dyn Fn()>>> = const { std::cell::RefCell::new(None) };
}

/// The whole way through `finish`: the person saves after Git answered about the filter.
#[test]
fn a_save_after_the_filter_check_stays_and_is_not_called_emptied() {
    for saves in [false, true] {
        let (_d, root) = repo();
        write(&root, "note.txt", "original");
        sh_git(&root, &["add", "."]);
        sh_git(&root, &["commit", "-qm", "base"]);
        let baseline = begin(&root).unwrap();
        write(&root, "note.txt", "");
        let note = root.join("note.txt");
        AFTER_FILTER_CHECK.set(saves.then(|| Box::new(move || std::fs::write(&note, "human").unwrap()) as Box<dyn Fn()>));
        let report = finish(&baseline);
        AFTER_FILTER_CHECK.set(None);
        let expected = if saves { "human" } else { "original" };
        assert_eq!(std::fs::read_to_string(root.join("note.txt")).unwrap(), expected);
        assert_eq!(report["restoredEmptiedPaths"].as_array().unwrap().len(), usize::from(!saves));
        assert_eq!(report["unrestoredEmptiedPaths"], json!([]));
    }
}

#[path = "frozen_write_safety_tests.rs"]
mod frozen_answers;

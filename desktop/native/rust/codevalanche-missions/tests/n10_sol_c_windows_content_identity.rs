//! SOL-C: real Windows filesystem + the public candidate/delivery boundary.
//! These are NOT tests of the D1 command runner (not present on this base).
//! All repositories are synthetic and retained: no fixture cleanup/deletion.
#![cfg(windows)]

use codevalanche_missions::merge::{self, GitMerge};
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::os::windows::{
    fs::{symlink_dir, symlink_file, OpenOptionsExt},
    process::CommandExt,
};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const WORKER: &str = "sol-c-worker";
static NEXT: AtomicU64 = AtomicU64::new(0);

fn run(dir: &Path, program: &str, args: &[&str]) -> Output {
    Command::new(program)
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .stdin(Stdio::null())
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .output()
        .unwrap_or_else(|e| panic!("fixture could not start {program}: {e}"))
}

fn git_bytes(dir: &Path, args: &[&str]) -> Vec<u8> {
    let out = run(dir, "git", args);
    assert!(
        out.status.success(),
        "fixture git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

fn git(dir: &Path, args: &[&str]) -> String {
    String::from_utf8(git_bytes(dir, args))
        .unwrap()
        .trim()
        .to_owned()
}

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

fn describe(result: &GitMerge) -> String {
    match result {
        GitMerge::NotApplicable => "not_applicable".into(),
        GitMerge::AlreadyIn { .. } => "already_in".into(),
        GitMerge::Ready { .. } => "ready".into(),
        GitMerge::Waiting { reason, files, .. } => format!("waiting:{reason}:{files:?}"),
        GitMerge::Held { reason, files, .. } => format!("held:{reason}:{files:?}"),
        GitMerge::Conflict { files, .. } => format!("conflict:{files:?}"),
        GitMerge::Merged { commit, .. } => format!("merged:{commit}"),
        GitMerge::Failed {
            reason, message, ..
        } => format!("failed:{reason}:{message}"),
        GitMerge::Stale { .. } => "stale".into(),
    }
}

struct Lab {
    main: PathBuf,
    wt: PathBuf,
    base: Value,
    before: String,
}

impl Lab {
    fn new(case: &str, crlf: bool) -> Self {
        let parent = std::env::var_os("SOL_C_FIXTURES")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("codevalanche-sol-c-retained"));
        let serial = NEXT.fetch_add(1, Ordering::Relaxed);
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = parent.join(format!("{case}-{}-{epoch}-{serial}", std::process::id()));
        let main = root.join("Owner spații [RO] & date");
        let wt = root.join("Agent spații [RO] & date");
        fs::create_dir_all(&main).unwrap();
        let hooks = root.join("empty-hooks");
        fs::create_dir_all(&hooks).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        // Every setting is local to this synthetic repository, before the
        // production snapshot is taken. Never change Maintainer's Git settings.
        for (key, value) in [
            ("user.name", "SOL-C fixture"),
            ("user.email", "sol-c@example.invalid"),
            ("core.autocrlf", if crlf { "true" } else { "false" }),
            ("core.longpaths", "true"),
            ("core.symlinks", "true"),
            ("core.quotePath", "false"),
            ("core.safecrlf", "false"),
            ("commit.gpgsign", "false"),
        ] {
            git(&main, &["config", "--local", key, value]);
        }
        git(
            &main,
            &[
                "config",
                "--local",
                "core.hooksPath",
                hooks.to_str().unwrap(),
            ],
        );
        write(
            &main.join("content.txt"),
            if crlf { b"base\r\n" } else { b"base\n" },
        );
        git(&main, &["add", "--", "content.txt"]);
        git(&main, &["commit", "-q", "-m", "synthetic base"]);
        git(
            &main,
            &["worktree", "add", "-q", "-b", WORKER, wt.to_str().unwrap()],
        );
        let before = git(&main, &["rev-parse", "HEAD"]);
        let base = merge::worktree_base(wt.to_str().unwrap(), None, None).expect("fixture base snapshot");
        eprintln!("SOL-C retained fixture: {}", root.display());
        Self {
            main,
            wt,
            base,
            before,
        }
    }

    fn prepare(&self) -> Value {
        match merge::prepare(
            self.wt.to_str().unwrap(),
            "SOL-C content identity",
            Some(&self.base),
            &Value::Null,
        ) {
            GitMerge::Ready { candidate, .. } => {
                assert_eq!(candidate["target"], self.before);
                assert_eq!(
                    candidate["tree"],
                    git(&self.wt, &["rev-parse", "HEAD^{tree}"])
                );
                candidate
            }
            other => panic!("candidate preparation: {}", describe(&other)),
        }
    }

    fn deliver(&self, candidate: &Value) -> GitMerge {
        merge::deliver(candidate, WORKER, Some(&self.base))
    }

    fn assert_delivered(&self, candidate: &Value, result: &GitMerge) {
        assert!(
            matches!(result, GitMerge::Merged { .. }),
            "{}",
            describe(result)
        );
        assert_eq!(git(&self.main, &["rev-parse", "HEAD"]), candidate["commit"]);
        assert_eq!(
            git(&self.main, &["rev-parse", "HEAD^{tree}"]),
            candidate["tree"],
            "K5: delivered tree must equal the inspected candidate tree"
        );
    }

    fn assert_not_delivered(&self, result: &GitMerge) {
        assert_eq!(
            git(&self.main, &["rev-parse", "HEAD"]),
            self.before,
            "delivery moved owner's HEAD despite {}",
            describe(result)
        );
        assert!(
            !matches!(result, GitMerge::Merged { .. }),
            "{}",
            describe(result)
        );
    }
}

// Catches trusting a stored proof tree while delivering a different commit
// tree. The false tree is a valid object from the same repo, not random data.
#[test]
fn n10_sol_c_01_different_recorded_tree_never_authorizes_delivery() {
    let lab = Lab::new("proof-tree-mismatch", false);
    write(&lab.wt.join("content.txt"), b"candidate\n");
    let mut candidate = lab.prepare();
    let old_tree = git(&lab.main, &["rev-parse", "HEAD^{tree}"]);
    assert_ne!(candidate["tree"], old_tree);
    candidate["tree"] = Value::String(old_tree);
    let result = lab.deliver(&candidate);
    assert!(
        matches!(result, GitMerge::Stale { .. }),
        "a different recorded verification tree must be stale, got {}",
        describe(&result)
    );
    lab.assert_not_delivered(&result);
}

// Catches shell splitting, lossy Unicode, quoted Git path parsing, and
// Windows separators leaking into repository-relative candidate paths.
#[test]
fn n10_sol_c_02_windows_paths_preserve_every_blob_and_tree() {
    let lab = Lab::new("windows-paths", false);
    let path = "dosar cu spații [RO] & date/Ședință & [proba].txt";
    let content = "conținut verificat: ăâîșț\n".as_bytes();
    write(&lab.wt.join(path), content);
    write(&lab.wt.join("other.txt"), b"independent\n");
    let candidate = lab.prepare();
    assert!(candidate["files"]
        .as_array()
        .unwrap()
        .contains(&Value::String(path.into())));
    assert_eq!(
        git_bytes(&lab.wt, &["show", &format!("HEAD:{path}")]),
        content
    );
    let result = lab.deliver(&candidate);
    lab.assert_delivered(&candidate, &result);
    assert_eq!(fs::read(lab.main.join(path)).unwrap(), content);
    assert_eq!(
        git_bytes(&lab.main, &["show", &format!("HEAD:{path}")]),
        content
    );
    assert_eq!(
        fs::read(lab.main.join("other.txt")).unwrap(),
        b"independent\n"
    );
}

// Catches comparing CRLF working bytes to LF blobs as if they were the
// same representation, or changing the delivered Git tree on checkout.
#[test]
fn n10_sol_c_03_crlf_checkout_delivers_the_inspected_lf_git_tree() {
    let lab = Lab::new("crlf", true);
    let disk = b"candidate\r\nsecond line\r\n";
    write(&lab.wt.join("content.txt"), disk);
    let candidate = lab.prepare();
    assert_eq!(fs::read(lab.wt.join("content.txt")).unwrap(), disk);
    assert_eq!(
        git_bytes(&lab.wt, &["show", "HEAD:content.txt"]),
        b"candidate\nsecond line\n"
    );
    let result = lab.deliver(&candidate);
    lab.assert_delivered(&candidate, &result);
    assert_eq!(fs::read(lab.main.join("content.txt")).unwrap(), disk);
    assert_eq!(
        git_bytes(&lab.main, &["show", "HEAD:content.txt"]),
        b"candidate\nsecond line\n"
    );
}

// Catches treating a substantive post-check edit as harmless EOL cleanup.
#[test]
fn n10_sol_c_04_crlf_content_changed_after_inspection_is_stale() {
    let lab = Lab::new("crlf-stale", true);
    write(&lab.wt.join("content.txt"), b"inspected\r\n");
    let candidate = lab.prepare();
    write(
        &lab.wt.join("content.txt"),
        b"different after inspection\r\n",
    );
    let result = lab.deliver(&candidate);
    assert!(
        matches!(result, GitMerge::Stale { .. }),
        "{}",
        describe(&result)
    );
    lab.assert_not_delivered(&result);
    assert_eq!(fs::read(lab.main.join("content.txt")).unwrap(), b"base\r\n");
}

fn exclusive(path: &Path) -> File {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(path)
        .unwrap();
    assert!(
        File::open(path).is_err(),
        "fixture must really deny a second Windows read"
    );
    lock
}

// Catches a failed status/read being silently treated as a clean candidate.
#[test]
fn n10_sol_c_05_locked_changed_candidate_never_authorizes_delivery() {
    let lab = Lab::new("locked-candidate", false);
    write(&lab.wt.join("content.txt"), b"inspected\n");
    let candidate = lab.prepare();
    // A clean locked file may legitimately use Git's cached stat data.
    // Force a real, different-size content change, then deny Git access;
    // unreadable content must not erase that post-inspection change.
    write(
        &lab.wt.join("content.txt"),
        b"changed after inspection and locked\n",
    );
    let lock = exclusive(&lab.wt.join("content.txt"));
    let result = lab.deliver(&candidate);
    lab.assert_not_delivered(&result);
    drop(lock); // release only our handle; retain every fixture file
    let retry = lab.deliver(&candidate);
    assert!(
        matches!(retry, GitMerge::Stale { .. }),
        "{}",
        describe(&retry)
    );
    lab.assert_not_delivered(&retry);
    assert_eq!(
        fs::read(lab.wt.join("content.txt")).unwrap(),
        b"changed after inspection and locked\n"
    );
    assert_eq!(fs::read(lab.main.join("content.txt")).unwrap(), b"base\n");
}

// Catches claiming success after Windows refuses replacement in F. It also
// proves a retry uses the very same candidate, without rebuilding the proof.
#[test]
fn n10_sol_c_06_locked_owner_file_keeps_head_and_bytes_then_retry_delivers() {
    let lab = Lab::new("locked-owner", false);
    write(&lab.wt.join("content.txt"), b"inspected\n");
    let candidate = lab.prepare();
    let lock = exclusive(&lab.main.join("content.txt"));
    let result = lab.deliver(&candidate);
    lab.assert_not_delivered(&result);
    drop(lock);
    assert_eq!(fs::read(lab.main.join("content.txt")).unwrap(), b"base\n");
    let retry = lab.deliver(&candidate);
    lab.assert_delivered(&candidate, &retry);
    assert_eq!(
        fs::read(lab.main.join("content.txt")).unwrap(),
        b"inspected\n"
    );
}

// Catches MAX_PATH truncation, omitted long paths, and two long names with
// a common prefix accidentally collapsing into a single candidate entry.
#[test]
fn n10_sol_c_07_long_paths_and_distinct_long_names_preserve_both_blobs() {
    let lab = Lab::new("long-paths", false);
    let dirs = format!("{}/{}/{}", "a".repeat(48), "b".repeat(48), "c".repeat(48));
    let first = format!("{dirs}/{}-one.txt", "same-prefix-".repeat(10));
    let second = format!("{dirs}/{}-two.txt", "same-prefix-".repeat(10));
    assert!(
        lab.wt.join(&first).as_os_str().len() > 300,
        "fixture must exceed MAX_PATH"
    );
    write(&lab.wt.join(&first), b"first long path\n");
    write(&lab.wt.join(&second), b"second long path\n");
    let candidate = lab.prepare();
    for path in [&first, &second] {
        assert!(candidate["files"]
            .as_array()
            .unwrap()
            .contains(&Value::String(path.clone())));
    }
    let result = lab.deliver(&candidate);
    lab.assert_delivered(&candidate, &result);
    assert_eq!(
        fs::read(lab.main.join(&first)).unwrap(),
        b"first long path\n"
    );
    assert_eq!(
        fs::read(lab.main.join(&second)).unwrap(),
        b"second long path\n"
    );
    assert_eq!(
        git_bytes(&lab.main, &["show", &format!("HEAD:{first}")]),
        b"first long path\n"
    );
    assert_eq!(
        git_bytes(&lab.main, &["show", &format!("HEAD:{second}")]),
        b"second long path\n"
    );
}

fn make_symlink(target: &str, link: &Path) {
    symlink_file(target, link).unwrap_or_else(|e| panic!("WINDOWS FIXTURE UNAVAILABLE: real file symlink required (Developer Mode or privilege), {e}"));
    assert!(fs::symlink_metadata(link).unwrap().file_type().is_symlink());
}

// Catches dereferencing a link into a regular file while assembling or
// delivering the candidate (same read content, but a different Git tree).
#[test]
fn n10_sol_c_08_real_symlink_preserves_mode_target_and_candidate_tree() {
    let lab = Lab::new("symlink", false);
    write(&lab.wt.join("content.txt"), b"inspected through link\n");
    make_symlink("content.txt", &lab.wt.join("linked.txt"));
    let candidate = lab.prepare();
    assert!(git(&lab.wt, &["ls-tree", "HEAD", "--", "linked.txt"]).starts_with("120000 blob "));
    assert_eq!(
        git_bytes(&lab.wt, &["show", "HEAD:linked.txt"]),
        b"content.txt"
    );
    let result = lab.deliver(&candidate);
    lab.assert_delivered(&candidate, &result);
    assert!(fs::symlink_metadata(lab.main.join("linked.txt"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(
        fs::read_link(lab.main.join("linked.txt")).unwrap(),
        Path::new("content.txt")
    );
    assert_eq!(
        fs::read(lab.main.join("linked.txt")).unwrap(),
        b"inspected through link\n"
    );
}

// Catches ignoring a symlink retarget after verification. The old link is
// moved outside W and retained, rather than deleted during the fixture.
#[test]
fn n10_sol_c_09_retargeted_symlink_is_stale_before_delivery() {
    let lab = Lab::new("symlink-stale", false);
    write(&lab.wt.join("other.txt"), b"other\n");
    make_symlink("content.txt", &lab.wt.join("linked.txt"));
    let candidate = lab.prepare();
    fs::rename(
        lab.wt.join("linked.txt"),
        lab.wt.parent().unwrap().join("original-link-retained"),
    )
    .unwrap();
    make_symlink("other.txt", &lab.wt.join("linked.txt"));
    let result = lab.deliver(&candidate);
    assert!(
        matches!(result, GitMerge::Stale { .. }),
        "{}",
        describe(&result)
    );
    lab.assert_not_delivered(&result);
    assert!(!lab.main.join("linked.txt").exists());
}

// Catches following an owner's directory link and overwriting a file
// outside F while delivering a new path from the candidate.
#[test]
fn n10_sol_c_10_owner_directory_symlink_collision_preserves_external_bytes() {
    let lab = Lab::new("directory-link-collision", false);
    write(&lab.wt.join("linked-dir/data.txt"), b"candidate\n");
    let candidate = lab.prepare();
    let external = lab.main.parent().unwrap().join("outside-owner-files");
    write(&external.join("data.txt"), b"owner outside repo\n");
    symlink_dir(&external, lab.main.join("linked-dir"))
        .unwrap_or_else(|e| panic!("WINDOWS FIXTURE UNAVAILABLE: directory symlink required, {e}"));
    let result = lab.deliver(&candidate);
    assert!(
        matches!(&result, GitMerge::Waiting { reason: "untracked_collision", files, .. } if files.contains(&"linked-dir/data.txt".into())),
        "{}",
        describe(&result)
    );
    lab.assert_not_delivered(&result);
    assert_eq!(
        fs::read(external.join("data.txt")).unwrap(),
        b"owner outside repo\n"
    );
}

// Catches skipping the content revalidation when W was moved/unavailable.
// Renaming preserves all files; the original candidate path is now absent.
#[test]
fn n10_sol_c_11_missing_candidate_worktree_never_authorizes_delivery() {
    let lab = Lab::new("moved-worktree", false);
    write(&lab.wt.join("content.txt"), b"inspected\n");
    let candidate = lab.prepare();
    let retained = lab.wt.parent().unwrap().join("agent-moved-retained");
    fs::rename(&lab.wt, &retained).unwrap();
    assert!(!lab.wt.exists());
    assert_eq!(
        fs::read(retained.join("content.txt")).unwrap(),
        b"inspected\n"
    );
    let result = lab.deliver(&candidate);
    lab.assert_not_delivered(&result);
}

// Catches reusing a proof after the owner's branch advanced: it must be
// checked on the new merged result before anything can be delivered.
#[test]
fn n10_sol_c_12_target_advanced_does_not_deliver_old_checked_tree() {
    let lab = Lab::new("target-advanced", false);
    write(&lab.wt.join("content.txt"), b"inspected\n");
    let candidate = lab.prepare();
    write(
        &lab.main.join("owner-new.txt"),
        b"owner after verification\n",
    );
    git(&lab.main, &["add", "--", "owner-new.txt"]);
    git(&lab.main, &["commit", "-q", "-m", "owner advanced"]);
    let advanced = git(&lab.main, &["rev-parse", "HEAD"]);
    let result = lab.deliver(&candidate);
    assert!(
        matches!(
            result,
            GitMerge::Waiting {
                reason: "target_advanced",
                ..
            }
        ),
        "{}",
        describe(&result)
    );
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD"]), advanced);
    assert_eq!(fs::read(lab.main.join("content.txt")).unwrap(), b"base\n");
    assert_eq!(
        fs::read(lab.main.join("owner-new.txt")).unwrap(),
        b"owner after verification\n"
    );
}

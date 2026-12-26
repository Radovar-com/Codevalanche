//! Z2-A (3 Dec): when Git fails to make an agent's copy, the app removes
//! only what it just created. On Windows another program (an antivirus, the
//! indexer) can keep a file of that incomplete copy, so the files cannot all
//! be removed. That must not keep Git's records or the new branch behind,
//! the leftover folder must be named in the answer, and the next creation
//! of the same copy removes it once the file is let go.
#![cfg(windows)]
use codevalanche_projects::{git, ProjectsContext};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn sandbox() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools")
        });
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let root = dir.path().join("workspaces/local-dev/cws_fixture");
    std::fs::create_dir_all(&root).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("workspaces"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-12-03T15:00:00.000Z".into(),
        authorization: None,
    };
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1/search-node-oracle.json"
    ))
    .unwrap();
    let mut m = fixture["workspace"].clone();
    m["id"] = json!("cws_fixture");
    m["rootDir"] = json!(root);
    m["createdAt"] = json!(ctx.now);
    m["updatedAt"] = json!(ctx.now);
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(
        root.join(".creator/workspace.json"),
        serde_json::to_vec_pretty(&m).unwrap(),
    )
    .unwrap();
    (dir, ctx, m)
}

fn result(answer: &Value) -> &Value {
    if answer["result"].is_object() {
        &answer["result"]
    } else {
        answer
    }
}

fn icacls(path: &Path, args: &[&str]) {
    let output = std::process::Command::new("icacls")
        .arg(path)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "icacls {args:?}: {}",
        String::from_utf8_lossy(&output.stdout)
    );
}

/// Lifts the fixture's deny entries before the temporary folder goes, also
/// when an assertion failed.
struct Unlock(PathBuf);
impl Drop for Unlock {
    fn drop(&mut self) {
        let _ = std::process::Command::new("icacls")
            .arg(&self.0)
            .args(["/remove:d", "*S-1-1-0", "/T", "/C", "/Q"])
            .output();
    }
}

fn leftovers(place: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(place)
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".checkout-cleanup-")
        })
        .map(|e| e.path())
        .collect()
}

#[test]
fn z2_a_3d_a_kept_file_does_not_keep_git_records_or_the_new_branch() {
    let (dir, ctx, m) = sandbox();
    let _unlock = Unlock(dir.path().to_path_buf());
    let project = ctx.root(&m).unwrap();
    let repo = project.join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("hello.txt"), "fixture\n").unwrap();
    git::run(&repo, &["add", "hello.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();

    // A folder whose file Windows will not delete, as when another program
    // keeps it: the file refuses deletion and its folder refuses deleting
    // its children. Renaming the folder that holds it still works.
    let held = dir.path().join("stage/held");
    std::fs::create_dir_all(&held).unwrap();
    std::fs::write(held.join("f.txt"), "kept by another program\n").unwrap();
    icacls(&held.join("f.txt"), &["/deny", "*S-1-1-0:(D)"]);
    icacls(&held, &["/deny", "*S-1-1-0:(DC)"]);

    // As soon as the app reserves the copy's folder, the kept folder lands in
    // it: Git then refuses the non-empty folder after it made the branch.
    let place = project.join(".creator-worktrees");
    let watcher = {
        let (place, held) = (place.clone(), held.clone());
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(60);
            while Instant::now() < deadline {
                if let Ok(entries) = std::fs::read_dir(&place) {
                    for entry in entries.flatten() {
                        if !entry.file_name().to_string_lossy().starts_with('.')
                            && entry.path().is_dir()
                        {
                            std::fs::rename(&held, entry.path().join("held")).unwrap();
                            return Some(entry.path());
                        }
                    }
                }
                std::thread::yield_now();
            }
            None
        })
    };
    let request = json!({"action":"worktree-create","branch":"projects/worker-z2a","createBranch":true,"startPoint":"HEAD"});
    let answer = git::handle_worktree_in(&ctx, &m, &repo, &request).unwrap();
    let copy = watcher
        .join()
        .unwrap()
        .expect("the copy's folder was reserved");
    let made = result(&answer);
    assert_eq!(made["ok"], false, "fixture must make Git fail: {answer}");

    // Git's records and the branch it just made are cleaned up.
    let branches = git::run(
        &repo,
        &["for-each-ref", "--format=%(refname)", "refs/heads/"],
    )
    .unwrap();
    assert!(
        !branches.contains("worker-z2a"),
        "the new branch was left behind: {branches}\n{answer}"
    );
    let listed = git::run(&repo, &["worktree", "list", "--porcelain"]).unwrap();
    assert!(!listed.contains("worker-z2a"), "{listed}");
    assert!(!copy.exists(), "the copy's place is free again");

    // The files that could not go are named where they are.
    let kept = leftovers(&place);
    assert_eq!(kept.len(), 1, "{kept:?}\n{answer}");
    assert!(kept[0].join("held/f.txt").is_file());
    assert_eq!(made["reason"], "worktree_cleanup_failed", "{answer}");
    let reported = made["cleanupLeftoverPath"]
        .as_str()
        .unwrap_or_else(|| panic!("no leftover reported: {answer}"));
    assert_eq!(
        PathBuf::from(reported).canonicalize().unwrap(),
        kept[0].canonicalize().unwrap()
    );
    assert!(
        made["message"].as_str().unwrap().contains(reported),
        "{answer}"
    );

    // Once the other program lets go, creating the same copy removes the
    // leftover and makes the copy.
    icacls(&kept[0], &["/remove:d", "*S-1-1-0", "/T", "/C", "/Q"]);
    let again = git::handle_worktree_in(&ctx, &m, &repo, &request).unwrap();
    let remade = result(&again);
    assert_eq!(remade["ok"], true, "{again}");
    assert_eq!(
        PathBuf::from(remade["worktreePath"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        copy.canonicalize().unwrap()
    );
    assert!(leftovers(&place).is_empty(), "{:?}", leftovers(&place));
}

/// Astra's audit (4 Dec): a folder that only carries the cleanup name, with
/// no record that the app set it aside, belongs to someone else. Creating
/// the copy must leave it whole, even though Git knows nothing about it.
#[test]
fn z2_a_4d_a_look_alike_folder_the_app_did_not_set_aside_is_kept() {
    let (dir, ctx, m) = sandbox();
    let project = ctx.root(&m).unwrap();
    let repo = project.join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("hello.txt"), "fixture\n").unwrap();
    git::run(&repo, &["add", "hello.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();

    // Learn where this copy goes and what its cleanup folders are called.
    let request = json!({"action":"worktree-create","branch":"projects/worker-z2b","createBranch":true,"startPoint":"HEAD"});
    let first = git::handle_worktree_in(&ctx, &m, &repo, &request).unwrap();
    let copy = PathBuf::from(result(&first)["worktreePath"].as_str().unwrap_or_else(|| panic!("{first}")));
    git::run(&repo, &["worktree", "remove", "--force", copy.to_str().unwrap()]).unwrap();
    git::run(&repo, &["branch", "-D", "projects/worker-z2b"]).unwrap();
    let name = copy.file_name().unwrap().to_string_lossy().into_owned();
    let hash = {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(name.as_bytes());
        digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    let place = copy.parent().unwrap().to_path_buf();
    let theirs = place.join(format!(".checkout-cleanup-{}-someone-elses", &hash[..12]));
    std::fs::create_dir_all(theirs.join("notes")).unwrap();
    std::fs::write(theirs.join("notes/keep.txt"), "not the app's\n").unwrap();

    let again = git::handle_worktree_in(&ctx, &m, &repo, &request).unwrap();
    assert_eq!(result(&again)["ok"], true, "{again}");
    assert!(
        theirs.join("notes/keep.txt").is_file(),
        "a folder the app never set aside was removed\n{again}"
    );
    assert_eq!(leftovers(&place).len(), 1);
    drop(dir);
}

/// Astra's re-check (4 Dec): the app stops (a crash) right after it moved the
/// failed copy aside and before it cleaned up Git. After the restart, creating
/// the same copy finishes that cleanup: the moved folder, Git's record and the
/// branch go, the copy is made, and a folder someone else put there stays.
#[test]
fn z2_a_4d_a_crash_between_moving_the_copy_aside_and_cleaning_up_is_recovered() {
    for before_move in [false, true] {
        recover_interrupted_creation(before_move);
    }
}

fn recover_interrupted_creation(before_move: bool) {
    let (dir, ctx, m) = sandbox();
    let project = ctx.root(&m).unwrap();
    let repo = project.join("Creator");
    std::fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(repo.join("hello.txt"), "fixture
").unwrap();
    git::run(&repo, &["add", "hello.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let branch = "projects/worker-z2c";

    // Git refuses the copy's folder because something lands in it at once.
    let blocker = dir.path().join("stage/blocker");
    std::fs::create_dir_all(&blocker).unwrap();
    std::fs::write(blocker.join("f.txt"), "in the way
").unwrap();
    let place = project.join(".creator-worktrees");
    let watcher = {
        let (place, blocker) = (place.clone(), blocker.clone());
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(60);
            while Instant::now() < deadline {
                if let Ok(entries) = std::fs::read_dir(&place) {
                    for entry in entries.flatten() {
                        if !entry.file_name().to_string_lossy().starts_with('.') && entry.path().is_dir() {
                            std::fs::rename(&blocker, entry.path().join("blocker")).unwrap();
                            return Some(entry.path());
                        }
                    }
                }
                std::thread::yield_now();
            }
            None
        })
    };
    *git::STOP_CLEANUP_AFTER_MOVE.lock().unwrap() = Some(branch.to_owned());
    let request = json!({"action":"worktree-create","branch":branch,"createBranch":true,"startPoint":"HEAD"});
    let answer = git::handle_worktree_in(&ctx, &m, &repo, &request).unwrap();
    *git::STOP_CLEANUP_AFTER_MOVE.lock().unwrap() = None;
    let copy = watcher.join().unwrap().expect("the copy's folder was reserved");
    assert_eq!(result(&answer)["ok"], false, "{answer}");
    // What the crash left: the moved folder, and the branch Git made.
    assert_eq!(leftovers(&place).len(), 1, "{answer}");
    let branches = git::run(&repo, &["for-each-ref", "--format=%(refname)", "refs/heads/"]).unwrap();
    assert!(branches.contains("worker-z2c"), "{branches}");
    if before_move {
        // The intent is durable on either side of rename. Restore the exact
        // on-disk state a process killed immediately before rename would leave.
        std::fs::rename(&leftovers(&place)[0], &copy).unwrap();
        let receipt = "codevalanche-cleanup-leftovers.json";
        let other = project.join("second-repo");
        git::run(&project, &["clone", "--quiet", "--no-hardlinks", "Creator", "second-repo"]).unwrap();
        std::fs::copy(repo.join(".git").join(receipt), other.join(".git").join(receipt)).unwrap();
        let other_request = json!({"action":"worktree-create","branch":"projects/other-z2c","createBranch":true,"startPoint":"HEAD"});
        let other_answer = git::handle_worktree_in(&ctx, &m, &other, &other_request).unwrap();
        assert_eq!(result(&other_answer)["ok"], true, "{other_answer}");
        assert!(copy.join("blocker/f.txt").is_file(), "the second repository consumed the original receipt");
    }

    // A folder with the same kind of name that the app never set aside.
    let name = copy.file_name().unwrap().to_string_lossy().into_owned();
    let hash = {
        use sha2::{Digest, Sha256};
        Sha256::digest(name.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    let theirs = place.join(format!(".checkout-cleanup-{}-someone-elses", &hash[..12]));
    std::fs::create_dir_all(theirs.join("notes")).unwrap();
    std::fs::write(theirs.join("notes/keep.txt"), "not the app's
").unwrap();

    // The restart: the same copy is asked for again.
    let again = git::handle_worktree_in(&ctx, &m, &repo, &request).unwrap();
    let remade = result(&again);
    assert_eq!(remade["ok"], true, "{again}");
    assert_eq!(
        PathBuf::from(remade["worktreePath"].as_str().unwrap()).canonicalize().unwrap(),
        copy.canonicalize().unwrap(),
        "made again under its own name: {again}"
    );
    let left = leftovers(&place);
    assert_eq!(left.len(), 1, "only the folder that is not the app's: {left:?}");
    assert!(theirs.join("notes/keep.txt").is_file(), "{again}");
    let listed = git::run(&repo, &["worktree", "list", "--porcelain"]).unwrap();
    assert_eq!(listed.matches("branch refs/heads/projects/worker-z2c").count(), 1, "one record, the new copy's: {listed}");
    assert!(!listed.contains("prunable"), "no record of the moved folder is left: {listed}");
    drop(dir);
}

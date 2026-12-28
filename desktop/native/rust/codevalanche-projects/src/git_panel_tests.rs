//! The Changes panel on a repository that is not the ordinary one.
use super::private_tests::{git, plain, repository};
use super::*;

fn act(root: &Path, mut body: Value) -> ProjectsResult<Value> {
    body["statusToken"] = status(root).unwrap()["statusToken"].clone();
    mutate_changes(root, &body)
}
fn shown(root: &Path) -> String {
    String::from_utf8(plain(root, &["status", "--porcelain"]).stdout).unwrap()
}
fn header(root: &Path, group: &str) -> String {
    diff(root, "old.txt", group, false).unwrap().lines().find(|line| line.starts_with("@@ ")).unwrap().to_owned()
}

#[test]
fn one_part_of_a_file_that_is_not_utf8_keeps_its_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    // Git for Windows turns line ends into CRLF on its own; the bytes asked about are the letters'.
    git(root, &["config", "core.autocrlf", "false"]);
    let (before, after) = (&b"caf\xe9 one\nsame\n"[..], &b"th\xe9 two\nsame\n"[..]);
    let file = root.join("old.txt");
    std::fs::write(&file, before).unwrap();
    git(root, &["add", "old.txt"]);
    git(root, &["commit", "-qm", "old"]);
    let hunk = |action: &str, group: &str| {
        act(root, json!({"action":action,"path":"old.txt","group":group,"hunkIndex":0,"hunkHeader":header(root, group),"confirm":true})).unwrap()
    };
    std::fs::write(&file, after).unwrap();
    hunk("stage-hunk", "unstaged");
    assert_eq!(plain(root, &["show", ":old.txt"]).stdout, after, "staged");
    hunk("unstage-hunk", "staged");
    assert_eq!(plain(root, &["show", ":old.txt"]).stdout, before, "unstaged");
    hunk("discard-hunk", "unstaged");
    assert_eq!(std::fs::read(&file).unwrap(), before, "discarded");
}

#[test]
fn unstaging_a_renamed_file_leaves_no_half_of_it_staged() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    git(root, &["mv", "note.txt", "moved.txt"]);
    act(root, json!({"action":"unstage","paths":["moved.txt"]})).unwrap();
    assert_eq!(shown(root), " D note.txt\n?? moved.txt\n");
}

#[test]
fn a_file_can_be_unstaged_before_the_first_commit() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q", "-b", "main"]);
    for name in ["keep.txt", "[id] \u{219}.txt"] {
        std::fs::write(root.join(name), "text\n").unwrap();
    }
    git(root, &["add", "-A"]);
    act(root, json!({"action":"unstage","paths":["[id] \u{219}.txt"]})).unwrap();
    let now = status(root).unwrap();
    assert_eq!(now["staged"].as_array().unwrap().len(), 1);
    assert_eq!(now["untracked"][0]["path"], "[id] \u{219}.txt");
    assert!(root.join("[id] \u{219}.txt").exists());
}

#[test]
fn a_branch_whose_remote_branch_is_not_there_counts_as_not_published() {
    let dir = tempfile::tempdir().unwrap();
    let (far, root) = (dir.path().join("far.git"), dir.path().join("work"));
    std::fs::create_dir(&far).unwrap();
    git(&far, &["init", "-q", "--bare", "-b", "main"]);
    git(dir.path(), &["clone", "-q", "far.git", "work"]);
    std::fs::write(root.join("a.txt"), "a\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "first"]);
    assert_eq!(activity_state(&root).unwrap()["upstream"], Value::Null);
    let settings = || Ok(json!({"effective":{}}));
    let pushed = mutate_activity(&root, &json!({"action":"push","setUpstream":true,"confirmDefaultBranch":true}), &settings).unwrap();
    assert_eq!(pushed["ok"], true, "{pushed}");
    assert_eq!(activity_state(&root).unwrap()["upstream"], "origin/main");
}

#[test]
fn switching_a_branch_never_writes_over_an_ignored_file() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    git(root, &["branch", "other"]);
    std::fs::write(root.join(".gitignore"), "local.json\n").unwrap();
    git(root, &["add", ".gitignore"]);
    git(root, &["commit", "-qm", "ignore"]);
    git(root, &["checkout", "-q", "other"]);
    std::fs::write(root.join("local.json"), "from the branch\n").unwrap();
    git(root, &["add", "local.json"]);
    git(root, &["commit", "-qm", "tracked here"]);
    git(root, &["checkout", "-q", "-"]);
    std::fs::write(root.join("local.json"), "mine, never committed\n").unwrap();
    let settings = || Ok(json!({"effective":{}}));
    let answer = mutate_activity(root, &json!({"action":"checkout_branch","name":"other"}), &settings);
    assert_eq!(std::fs::read_to_string(root.join("local.json")).unwrap(), "mine, never committed\n", "{answer:?}");
}

#[test]
fn a_pull_keeps_the_ignored_files_of_the_folder() {
    a_pull_keeps("local.env");
}

/// N115: the same place on the disk under a name Git does not take for it.
#[test]
#[cfg_attr(not(windows), ignore = "needs a disk that takes Local.env and local.env for one file, as Windows does")]
fn a_pull_keeps_an_ignored_file_whose_name_differs_in_letter_case() {
    a_pull_keeps("Local.env");
}

fn a_pull_keeps(mine: &str) {
    let dir = tempfile::tempdir().unwrap();
    let (root, theirs) = (dir.path().join("mine"), dir.path().join("theirs"));
    std::fs::create_dir_all(&theirs).unwrap();
    repository(&theirs);
    git(dir.path(), &["clone", "-q", "--no-hardlinks", "theirs", "mine"]);
    std::fs::write(theirs.join("local.env"), "theirs").unwrap();
    git(&theirs, &["add", "-A"]);
    git(&theirs, &["commit", "-qm", "their settings"]);
    std::fs::write(root.join(".git/info/exclude"), format!("{mine}\n")).unwrap();
    std::fs::write(root.join(mine), "mine").unwrap();
    let settings = || Ok(json!({"effective":{}}));
    let pull = || mutate_activity(&root, &json!({"action":"pull","confirmDefaultBranch":true}), &settings).unwrap();

    let refused = pull();
    assert_eq!(std::fs::read_to_string(root.join(mine)).unwrap(), "mine", "{refused}");
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["result"]["code"], "ignored_files_in_the_way", "{refused}");
    assert_eq!(refused["result"]["files"], json!([mine]));
    assert!(refused["result"]["failure"].is_null(), "{refused}");
    std::fs::rename(root.join(mine), dir.path().join("aside")).unwrap();
    assert_eq!(pull()["ok"], true, "once it is out of the way");
    assert_eq!(std::fs::read_to_string(root.join("local.env")).unwrap(), "theirs");
}

#[cfg(unix)]
#[test]
fn a_push_ends_at_its_limit_also_while_it_says_something() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (far, root) = (dir.path().join("far.git"), dir.path().join("work"));
    std::fs::create_dir(&far).unwrap();
    git(&far, &["init", "-q", "--bare", "-b", "main"]);
    git(dir.path(), &["clone", "-q", "far.git", "work"]);
    std::fs::write(root.join("a.txt"), "a\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "first"]);
    let hook = far.join("hooks/pre-receive");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    let push = |to: &str, script: &str| {
        std::fs::write(&hook, format!("#!/bin/sh\ncat >/dev/null\n{script}\n")).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        run_with_timeout(&root, &["push", "--porcelain", "origin", &format!("refs/heads/main:refs/heads/{to}")], Duration::from_secs(3))
    };
    // It holds the project, and file saves in every project wait for it.
    assert_eq!(push("late", "for n in 1 2 3 4 5 6; do echo step $n >&2; sleep 1; done").unwrap_err().code, "git_timed_out");
    push("main", "echo step >&2").unwrap();
    assert_eq!(plain(&far, &["log", "--format=%s", "main"]).stdout, b"first\n");
    assert_eq!(push("other", "exec sleep 6").unwrap_err().code, "git_timed_out");
}

#[test]
fn a_branch_that_is_only_on_the_server_opens_as_its_own_branch() {
    let dir = tempfile::tempdir().unwrap();
    let (far, root) = (dir.path().join("far"), dir.path().join("work"));
    std::fs::create_dir(&far).unwrap();
    repository(&far);
    git(&far, &["branch", "team/colours"]);
    git(dir.path(), &["clone", "-q", "far", "work"]);
    let settings = || Ok(json!({"effective":{}}));
    let answer = mutate_activity(&root, &json!({"action":"checkout_branch","name":"origin/team/colours"}), &settings).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    let now = activity_state(&root).unwrap();
    assert_eq!((&now["currentBranch"], &now["upstream"]), (&json!("team/colours"), &json!("origin/team/colours")));
}

#[test]
fn commits_made_on_no_branch_are_not_left_behind_by_a_switch() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    git(root, &["branch", "other"]);
    git(root, &["checkout", "-q", "--detach"]);
    let settings = || Ok(json!({"effective":{}}));
    let switch = |name: &str| mutate_activity(root, &json!({"action":"checkout_branch","name":name}), &settings).unwrap();
    assert_eq!(switch("other")["ok"], true, "nothing to lose");
    git(root, &["checkout", "-q", "--detach"]);
    std::fs::write(root.join("made.txt"), "work\n").unwrap();
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "made on no branch"]);
    let refused = switch("other");
    assert_eq!(refused["result"]["code"], "commits_on_no_branch", "{refused}");
    assert!(root.join("made.txt").exists());
    let kept = mutate_activity(root, &json!({"action":"create_branch","name":"kept"}), &settings).unwrap();
    assert_eq!(kept["ok"], true, "{kept}");
    assert_eq!(switch("other")["ok"], true);
}

#[test]
fn a_switch_refused_for_ignored_files_names_them_and_changes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    let home = activity_state(root).unwrap()["currentBranch"].as_str().unwrap().to_owned();
    git(root, &["checkout", "-qb", "other"]);
    std::fs::create_dir_all(root.join("cache")).unwrap();
    for (file, text) in [("local.env", "theirs"), ("cache/set\u{103}ri.txt", "theirs"), ("fine.txt", "theirs")] {
        std::fs::write(root.join(file), text).unwrap();
    }
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "their files"]);
    git(root, &["checkout", "-q", &home]);
    std::fs::write(root.join(".gitignore"), "local.env\ncache\nkept.log\n").unwrap();
    git(root, &["add", ".gitignore"]);
    git(root, &["commit", "-qm", "ignore"]);
    for (file, text) in [("local.env", "mine"), ("cache", "a file where they have a folder"), ("kept.log", "not in the way")] {
        std::fs::write(root.join(file), text).unwrap();
    }
    let settings = || Ok(json!({"effective":{}}));
    let switch = |name: &str| mutate_activity(root, &json!({"action":"checkout_branch","name":name}), &settings);

    let refused = switch("other").unwrap();
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["result"]["code"], "ignored_files_in_the_way", "{refused}");
    assert_eq!(refused["result"]["files"], json!(["cache", "local.env"]));
    assert_eq!(activity_state(root).unwrap()["currentBranch"], home.as_str());
    assert_eq!(std::fs::read_to_string(root.join("local.env")).unwrap(), "mine");

    // Another refusal of Git keeps its own words.
    std::fs::rename(root.join("local.env"), root.join("my.log")).unwrap();
    std::fs::remove_file(root.join("cache")).unwrap();
    std::fs::write(root.join(".git/info/exclude"), "my.log\n").unwrap();
    std::fs::write(root.join(".git/index.lock"), "").unwrap();
    assert_eq!(switch("other").unwrap_err().code, "git_command_failed");
    std::fs::remove_file(root.join(".git/index.lock")).unwrap();
    assert_eq!(switch("other").unwrap()["ok"], true, "once they are out of the way");
}

#[test]
fn discarding_a_conflict_or_a_repository_inside_says_which_it_is() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    let discard = |path: &str| act(root, json!({"action":"discard","paths":[path],"confirm":true})).unwrap_err();
    let inside = root.join("inside");
    std::fs::create_dir(&inside).unwrap();
    repository(&inside);
    git(root, &["add", "inside"]);
    git(root, &["commit", "-qm", "a repository inside"]);
    std::fs::write(inside.join("note.txt"), "changed\n").unwrap();
    assert_eq!(discard("inside").code, "discard_submodule");
    git(&inside, &["checkout", "-q", "--", "."]);

    git(root, &["checkout", "-qb", "side"]);
    std::fs::write(root.join("note.txt"), "side\n").unwrap();
    git(root, &["commit", "-qam", "side"]);
    git(root, &["checkout", "-q", "-"]);
    std::fs::write(root.join("note.txt"), "main\n").unwrap();
    git(root, &["commit", "-qam", "main"]);
    plain(root, &["merge", "side"]);
    let before = std::fs::read(root.join("note.txt")).unwrap();
    assert_eq!(discard("note.txt").code, "discard_conflict");
    assert_eq!(std::fs::read(root.join("note.txt")).unwrap(), before);
}

#[test]
fn a_push_that_fails_after_the_commit_says_the_commit_is_there() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    // The app commits in the owner's name.
    git(root, &["config", "user.name", "t"]);
    git(root, &["config", "user.email", "t@t"]);
    git(root, &["remote", "add", "origin", "./nowhere.git"]);
    std::fs::write(root.join("made.txt"), "work\n").unwrap();
    let settings = || Ok(json!({"effective":{}}));
    let answer = mutate_activity(root, &json!({"action":"commit_and_push","message":"made","confirmDefaultBranch":true}), &settings).unwrap();
    let head = plain(root, &["rev-parse", "HEAD"]).stdout;
    let head = String::from_utf8(head).unwrap();
    assert_eq!(plain(root, &["log", "-1", "--format=%s"]).stdout, b"made\n");
    assert_eq!(answer["ok"], false, "{answer}");
    let progress = answer["result"]["progress"].as_array().unwrap();
    assert!(progress.contains(&json!({"phase":"committed","message":head.trim()})), "{answer}");
}

#[test]
fn a_late_local_commit_is_not_blamed_on_the_remote_and_a_late_push_is() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    std::fs::write(root.join("note.txt"), "later\n").unwrap();
    let late = run_with_timeout(root, &["commit", "-qam", "late"], Duration::ZERO).unwrap_err();
    assert_eq!(late.code, "git_timed_out");
    assert!(late.message.contains("local Git operation"), "{}", late.message);
    assert!(!late.message.contains("remote") && !late.message.contains("connection"), "{}", late.message);
    for words in [crate::git_plain_words::describe(&late.message, true), crate::git_plain_words::describe("git_timeout_after_60000ms", false)] {
        assert_eq!(words.code, "timed_out");
        assert!(words.message.contains("connection to the remote"), "{}", words.message);
    }
}

#[test]
fn the_branch_list_follows_a_real_checkout_and_leaves_its_edits_alone() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    let kept = std::fs::read(root.join("note.txt")).unwrap();
    let checkout = root.join(".creator-worktrees").join("topic");
    let topic = |list: &Value| list["branches"].as_array().unwrap().iter().find(|b| b["shortName"] == "topic").unwrap().clone();
    git(root, &["worktree", "add", "-q", "-b", "topic", checkout.to_str().unwrap()]);
    std::fs::write(checkout.join("note.txt"), "edited\n").unwrap();
    let list = branches(root).unwrap();
    let place = topic(&list)["checkedOutInWorktree"].as_str().unwrap().to_owned();
    assert_eq!(Path::new(&place).canonicalize().unwrap(), checkout.canonicalize().unwrap());
    assert_eq!(list["worktrees"].as_array().unwrap().len(), 2, "{list}");
    assert_eq!(std::fs::read(checkout.join("note.txt")).unwrap(), b"edited\n");
    assert_eq!(std::fs::read(root.join("note.txt")).unwrap(), kept);
    git(root, &["worktree", "remove", "--force", checkout.to_str().unwrap()]);
    let list = branches(root).unwrap();
    assert_eq!(list["worktrees"].as_array().unwrap().len(), 1, "{list}");
    assert!(topic(&list)["checkedOutInWorktree"].is_null(), "{list}");
}

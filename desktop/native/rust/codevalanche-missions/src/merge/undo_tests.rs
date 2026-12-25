//! Whether Undo is offered is read in the background, so it starts no program
//! the project names, and what it cannot read is not offered.
use super::revert_offer;
use std::path::{Path, PathBuf};
use std::process::Command;

fn plain(dir: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap()
}
fn git(dir: &Path, args: &[&str]) -> String {
    let out = plain(dir, args);
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}
fn slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}
/// Two commits; the second, the one to undo, wrote `a.txt`.
fn repository(dir: &Path) -> (PathBuf, String) {
    let root = dir.join("work");
    std::fs::create_dir(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    for (name, text) in [("other.txt", "one\n"), ("a.txt", "same\n")] {
        std::fs::write(root.join(name), text).unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", name]);
    }
    let commit = git(&root, &["rev-parse", "HEAD"]);
    (root, commit)
}
fn started(dir: &Path) -> bool {
    std::fs::remove_file(dir.join("started")).is_ok()
}

#[test]
fn the_offer_starts_no_filter_and_sees_every_change() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let (root, commit) = repository(dir);
    let command = format!("echo x >> \"{}\"; cat", slashes(&dir.join("started")));
    git(&root, &["config", "filter.trap.clean", &command]);
    std::fs::create_dir_all(root.join(".git/info")).unwrap();
    std::fs::write(root.join(".git/info/attributes"), "*.txt filter=trap\n").unwrap();
    for (name, text, offer) in [
        ("a.txt", "same\n", Ok(())),
        ("other.txt", "two\n", Ok(())),
        ("a.txt", "diff\n", Err("changed_after")),
    ] {
        std::fs::write(root.join(name), text).unwrap();
        let file = std::fs::File::options().write(true).open(root.join(name)).unwrap();
        file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000)).unwrap();
        let said = revert_offer(&root, &commit);
        assert!(!started(dir), "the planted program ran: {name} {text:?}");
        assert_eq!(said, offer, "{name} {text:?}");
    }
    plain(&root, &["status"]);
    assert!(started(dir), "the fixture's filter never runs");
}

#[test]
fn a_later_commit_or_an_unreadable_folder_takes_the_offer_back() {
    let dir = tempfile::tempdir().unwrap();
    let (root, commit) = repository(dir.path());
    std::fs::write(root.join("other.txt"), "two\n").unwrap();
    git(&root, &["commit", "-qam", "elsewhere"]);
    assert_eq!(revert_offer(&root, &commit), Ok(()));
    git(&root, &["config", "extensions.futureThing", "true"]);
    assert_eq!(revert_offer(&root, &commit), Err("changed_after"));
    git(&root, &["config", "--unset", "extensions.futureThing"]);
    std::fs::write(root.join("a.txt"), "later\n").unwrap();
    git(&root, &["commit", "-qam", "same file"]);
    assert_eq!(revert_offer(&root, &commit), Err("changed_after"));
}

#[test]
fn a_missing_object_starts_no_planted_transport() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let (root, commit) = repository(dir);
    let command = format!("echo x >> \"{}\"; false", slashes(&dir.join("started")));
    for (key, value) in [
        ("core.repositoryFormatVersion", "1"),
        ("extensions.partialClone", "trap"),
        ("remote.trap.promisor", "true"),
        ("remote.trap.url", slashes(&root).as_str()),
        ("remote.trap.uploadpack", command.as_str()),
    ] {
        git(&root, &["config", key, value]);
    }
    let tree = git(&root, &["rev-parse", "HEAD^{tree}"]);
    let object = root.join(".git/objects").join(&tree[..2]).join(&tree[2..]);
    std::fs::rename(object, dir.join("kept")).unwrap();
    assert!(revert_offer(&root, &commit).is_err());
    assert!(!started(dir), "the planted program ran");
    plain(&root, &["diff", "--cached"]);
    assert!(started(dir), "the fixture's transport never runs");
}

/// The merge deleted settings files and the project ignores them since: the
/// owner's own ones, made after it, are never written over by the undo.
#[test]
fn undo_waits_while_an_ignored_file_stands_where_it_brings_one_back() {
    undo_waits_for(&[("local.env", "local.env"), ("cache/[a].txt", "cache"), ("cache", "cache/a.txt"), ("cache/a.txt", "cache/a.txt")]);
}

/// Git's list of names begins with the space of the first one.
#[test]
fn undo_waits_for_an_ignored_file_whose_path_begins_with_a_space() {
    undo_waits_for(&[(" Config/.env", " Config/.env"), ("Config/.env", "Config/.env")]);
}

/// N115: the same place on the disk under a name git does not take for it.
#[test]
#[cfg_attr(not(windows), ignore = "needs a disk that takes Local.env and local.env for one file, as Windows does")]
fn undo_waits_for_an_ignored_file_whose_name_differs_in_letter_case() {
    undo_waits_for(&[("local.env", "Local.env"), ("cache/a.txt", "Cache"), ("cache", "Cache/a.txt"), ("cache/a.txt", "Cache/A.txt")]);
}

fn undo_waits_for(cases: &[(&str, &str)]) {
    for (deleted, mine) in cases {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("r");
        std::fs::create_dir_all(&root).unwrap();
        let put = |path: &str, text: &str| {
            std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
            std::fs::write(root.join(path), text).unwrap();
        };
        git(&root, &["init", "-q", "-b", "main"]);
        put("a.txt", "a\n");
        put(deleted, "of the project\n");
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-qm", "base"]);
        git(&root, &["rm", "-q", "--", &format!(":(literal){deleted}")]);
        put(".gitignore", "local.env\ncache\nLocal.env\nCache\n.env\n");
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-qm", "the agent's work"]);
        let commit = git(&root, &["rev-parse", "HEAD"]);
        assert_eq!(revert_offer(&root, &commit), Ok(()), "{deleted}");

        put(mine, "mine\n");
        assert_eq!(revert_offer(&root, &commit), Err("changed_after"), "{deleted} over {mine}");
        let undone = super::undo_merge(root.to_str().unwrap(), "main", "before", &commit, None, &Default::default());
        assert!(matches!(undone, super::Undo::NotOffered("changed_after")), "{deleted} over {mine}");
        assert_eq!(std::fs::read_to_string(root.join(mine)).unwrap(), "mine\n");
        std::fs::remove_file(root.join(mine)).unwrap();
        if let Some((folder, _)) = mine.split_once('/') {
            std::fs::remove_dir(root.join(folder)).unwrap();
        }
        assert_eq!(revert_offer(&root, &commit), Ok(()), "{deleted}, once it is out of the way");
    }
}

/// A merge that itself put another file in the place of one it deleted is
/// still undone: nothing there is the owner's.
#[test]
fn undo_stays_offered_when_the_merge_itself_filled_the_place() {
    renamed_by_the_merge("notes", "notes/a.txt");
}

#[test]
#[cfg_attr(not(windows), ignore = "needs a disk that takes Local.env and local.env for one file, as Windows does")]
fn undo_stays_offered_when_the_merge_changed_only_the_letter_case_of_a_name() {
    renamed_by_the_merge("Readme.md", "README.md");
}

fn renamed_by_the_merge(old: &str, new: &str) {
    let temp = tempfile::tempdir().unwrap();
    let (root, _) = repository(temp.path());
    std::fs::write(root.join(old), "text\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "base"]);
    git(&root, &["rm", "-q", "--", old]);
    std::fs::create_dir_all(root.join(new).parent().unwrap()).unwrap();
    std::fs::write(root.join(new), "text\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "the agent's work"]);
    let commit = git(&root, &["rev-parse", "HEAD"]);
    assert_eq!(revert_offer(&root, &commit), Ok(()));
    if new.starts_with(&format!("{old}/")) {
        std::fs::write(root.join(".git/info/exclude"), "mine.txt\n").unwrap();
        std::fs::write(root.join(old).join("mine.txt"), "mine\n").unwrap();
        assert_eq!(revert_offer(&root, &commit), Err("changed_after"), "an ignored file in the new folder");
    }
}

//! What the checks before a merge cannot read is never "nothing found", and
//! reading it starts no program the project names.
use super::*;

fn plain(dir: &Path, args: &[&str]) -> std::process::Output {
    let author = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    std::process::Command::new("git").args(author).args(args).current_dir(dir).output().unwrap()
}
fn out(dir: &Path, args: &[&str]) -> String {
    let done = plain(dir, args);
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    String::from_utf8_lossy(&done.stdout).trim().to_owned()
}

/// A clone that has not got one file's content yet. Git gets it with a
/// program of the project's settings.
#[test]
fn content_not_on_this_computer_starts_no_planted_transport_and_is_not_passed() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("work");
    std::fs::create_dir(&root).unwrap();
    out(&root, &["init", "-q", "-b", "main"]);
    let commit = |name: &str, text: &str| {
        std::fs::write(root.join(name), text).unwrap();
        out(&root, &["add", "."]);
        out(&root, &["commit", "-qm", name]);
        out(&root, &["rev-parse", "HEAD"])
    };
    commit("package.json", "{\"scripts\":{\"prepare\":\"one\"}}\n");
    let base = commit("a.txt", "a\n");
    commit("package.json", "{}\n");
    commit("notes.txt", "notes\n");
    let list = changes(&root, &base, false).unwrap();
    assert_eq!(held_in_history(&root, &base), Ok(Vec::new()));
    assert_eq!(hook_changes(&root, &base, &list, None), [("package.json".to_owned(), "hooks")]);

    let sign = temp.path().join("started");
    let command = format!("echo x >> \"{}\"; false", sign.to_string_lossy().replace('\\', "/"));
    let here = root.to_string_lossy().replace('\\', "/");
    for (key, value) in [
        ("core.repositoryFormatVersion", "1"),
        ("extensions.partialClone", "trap"),
        ("remote.trap.promisor", "true"),
        ("remote.trap.url", here.as_str()),
        ("remote.trap.uploadpack", command.as_str()),
    ] {
        out(&root, &["config", key, value]);
    }
    let blob = |spec: &str| out(&root, &["rev-parse", spec]);
    let (old, new, notes) = (blob(&format!("{base}:package.json")), blob("HEAD:package.json"), blob("HEAD:notes.txt"));
    for id in [&old, &new, &notes] {
        std::fs::rename(root.join(".git/objects").join(&id[..2]).join(&id[2..]), temp.path().join(id)).unwrap();
    }
    let unread = held_in_history(&root, &base).unwrap_err();
    assert!(unread.contains("package.json") || unread.contains("notes.txt"), "{unread}");
    assert_eq!(hook_changes(&root, &base, &list, None), [("package.json".to_owned(), "hooks")], "both sides unread");
    // The list of files is missing too, as in a clone without its folders.
    let tree = blob(&format!("{base}^{{tree}}"));
    std::fs::rename(root.join(".git/objects").join(&tree[..2]).join(&tree[2..]), temp.path().join(&tree)).unwrap();
    assert_eq!(hook_changes(&root, &base, &list, None), [("package.json".to_owned(), "hooks")], "the list of files unread");
    assert!(!sign.exists(), "the planted program ran");
    plain(&root, &["cat-file", "-p", &notes]);
    assert!(sign.exists(), "the fixture's transport never runs");
}

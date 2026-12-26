use super::*;

fn git(root: &Path, args: &[&str]) {
    let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
        .args(args).current_dir(root).status().unwrap().success();
    assert!(ok, "git {args:?}");
}

#[test]
fn f44b_history_lists_commits_and_each_commit_shows_only_its_own_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q", "-b", "main"]);
    assert_eq!(history::read(root, 0).unwrap(), (vec![], false), "no commit yet, no history and no error");
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "first"]);
    std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(root.join("b.txt"), "new\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "second: two files"]);

    let (commits, more) = history::read(root, 0).unwrap();
    assert!(!more);
    assert_eq!(commits.len(), 2);
    assert_eq!(commits[0]["subject"], "second: two files");
    assert_eq!(commits[0]["author"], "t");
    let second = commits[0]["sha"].as_str().unwrap().to_string();
    let first = commits[1]["sha"].as_str().unwrap().to_string();
    assert_eq!(second.len(), 40);

    let q = BTreeMap::from([("sha".to_string(), second[..10].to_string())]);
    let (full, parent) = commit_arg(root, &q).unwrap();
    assert_eq!(full, second);
    let files = numstat(&run(root, &["diff", "--numstat", "-z", "--find-renames", parent.as_deref().unwrap(), &full, "--"]).unwrap()).unwrap();
    let paths: Vec<_> = files["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect();
    assert_eq!(paths, ["a.txt", "b.txt"]);
    assert_eq!(files["linesAdded"], 2);

    // The root commit has no parent and still lists its file.
    let q = BTreeMap::from([("sha".to_string(), first.clone())]);
    let (full, parent) = commit_arg(root, &q).unwrap();
    assert!(parent.is_none());
    let files = numstat(&run(root, &["diff-tree", "--root", "-r", "--no-commit-id", "--numstat", "-z", "--find-renames", &full, "--"]).unwrap()).unwrap();
    assert_eq!(files["filesChanged"], 1);

    for bad in ["", "abc", "--output=x", "HEAD", "main", "zzzzzzzz", "0000000000"] {
        let q = BTreeMap::from([("sha".to_string(), bad.to_string())]);
        assert!(commit_arg(root, &q).is_err(), "{bad:?} is refused");
    }
}

#[test]
fn a_long_history_goes_on_and_one_that_cannot_be_read_is_not_empty() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q", "-b", "main"]);
    for i in 1..=53 {
        git(root, &["commit", "-q", "--allow-empty", "-m", &format!("commit {i}")]);
    }
    let page = |skip: &str| history::answer(root, &BTreeMap::from([("skip".to_string(), skip.to_string())]));
    let first = history::answer(root, &BTreeMap::new()).unwrap();
    assert_eq!((first["history"].as_array().unwrap().len(), &first["more"]), (50, &json!(true)));
    let last = page("50").unwrap();
    assert_eq!((last["history"][2]["subject"].as_str(), last["history"].as_array().unwrap().len(), &last["more"]), (Some("commit 1"), 3, &json!(false)));
    assert_eq!(page("--output=x").unwrap_err().status, 400);

    let head = run(root, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    let object = root.join(".git/objects").join(&head[..2]).join(&head[2..]);
    std::fs::remove_file(&object).unwrap();
    assert!(page("0").is_err(), "a damaged repository does not look like a new one");
}

use super::*;

fn git(root: &Path, args: &[&str]) {
    let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
        .args(args).current_dir(root).status().unwrap().success();
    assert!(ok, "git {args:?}");
}

#[test]
fn f29_compare_lists_what_this_branch_changed_since_it_left_the_chosen_one() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q", "-b", "main"]);
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "base"]);
    git(root, &["checkout", "-qb", "feature"]);
    std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(root.join("b.txt"), "new\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "work"]);
    // main moves on after the branch left it: that is not this branch's change.
    git(root, &["checkout", "-q", "main"]);
    std::fs::write(root.join("c.txt"), "later\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "later on main"]);
    git(root, &["checkout", "-q", "feature"]);

    let q = BTreeMap::from([("base".to_string(), "main".to_string())]);
    let (base, merge) = compare_base(root, &q).unwrap();
    assert_eq!(base, "main");
    let files = numstat(&run(root, &["diff", "--numstat", "-z", "--find-renames", &merge, "--"]).unwrap()).unwrap();
    let paths: Vec<_> = files["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect();
    assert_eq!(paths, ["a.txt", "b.txt"]);
    assert_eq!(files["linesAdded"], 2);

    for bad in ["", "--output=x", "main..feature", "a b", "../x", "nope"] {
        let q = BTreeMap::from([("base".to_string(), bad.to_string())]);
        assert!(compare_base(root, &q).is_err(), "{bad:?} is refused");
    }
}

use super::*;
use ProjectUse::{Files, Git, Local, Record};

fn area(folders: &[&Path]) -> Area {
    Area(folders.iter().map(|p| p.to_path_buf()).collect())
}

fn git(root: &Path, args: &[&str]) {
    crate::git::run(root, args).unwrap();
}

fn repo(root: &Path) {
    std::fs::create_dir_all(root).unwrap();
    git(root, &["init", "--initial-branch=main"]);
    git(root, &["config", "user.name", "Fixture"]);
    git(root, &["config", "user.email", "fixture@example.test"]);
    git(root, &["commit", "--allow-empty", "-m", "fixture"]);
}

fn temp() -> tempfile::TempDir {
    tempfile::tempdir_in(std::env::var_os("FN1_TEST_ROOT").expect("FN1_TEST_ROOT must name owned test storage")).unwrap()
}

#[test]
fn git_activity_and_local_metadata_keep_their_exclusion_boundaries() {
    let mut state = Owners::default();
    state.projects.insert("a".into(), Git(None));
    assert!(!state.allows("a", &Local));
    assert!(!state.allows("a", &Git(None)));
    assert!(!state.allows("b", &Git(None)));
    assert!(state.allows("b", &Local));
    state.projects.insert("a".into(), Local);
    assert!(!state.allows("a", &Git(None)));
    assert!(!state.allows("a", &Local));
    assert!(state.allows("b", &Git(None)));
    state.projects.clear();
    state.whole = true;
    assert!(!state.allows("b", &Git(None)));
    assert!(!state.allows("b", &Local));
}

#[test]
fn a_save_runs_only_beside_a_git_write_in_folders_apart() {
    let (a, b) = (Path::new("/p/a"), Path::new("/p/b"));
    let save = || Files(area(&[b]));
    let mut state = Owners::default();
    for (held, beside) in [
        (Git(Some(area(&[a]))), true),
        (Git(Some(area(&[a, b]))), false),
        (Git(None), false),
        (Local, false),
        (Files(area(&[a])), false),
        (Record(area(&[a])), false),
    ] {
        state.projects.insert("a".into(), held.clone());
        assert_eq!(state.allows("b", &save()), beside, "{held:?}");
        assert!(!state.allows("a", &save()), "one project, in turn: {held:?}");
        // The same answer when the save came first.
        state.projects = BTreeMap::from([("b".into(), save())]);
        assert_eq!(state.allows("a", &held), beside, "{held:?}");
        state.projects.clear();
    }
    state.whole = true;
    assert!(!state.allows("b", &save()));
}

#[test]
fn a_metadata_write_waits_only_for_a_repository_that_holds_it() {
    let (a, b) = (Path::new("/p/a"), Path::new("/p/a/b"));
    let mut state = Owners::default();
    for (held, beside) in [
        (Git(Some(area(&[a]))), false),
        (Git(Some(area(&[Path::new("/p/c")]))), true),
        (Git(None), false),
        (Local, true),
        (Record(area(&[a])), true),
    ] {
        state.projects = BTreeMap::from([("a".into(), held.clone())]);
        assert_eq!(state.allows("b", &Record(area(&[b]))), beside, "{held:?}");
        state.projects = BTreeMap::from([("b".into(), Record(area(&[b])))]);
        assert_eq!(state.allows("a", &held), beside, "{held:?}");
        assert!(!state.allows("b", &held));
    }
}

#[test]
fn folders_that_changed_during_the_wait_are_not_claimed() {
    let manifest = serde_json::json!({"id": "changed-during-wait"});
    let calls = std::cell::Cell::new(0);
    let moving = || {
        calls.set(calls.get() + 1);
        // The second reading counts only if nobody can act in between.
        assert_eq!(owned().projects.contains_key("changed-during-wait"), calls.get() == 2);
        Some(area(&[Path::new(if calls.get() == 1 { "/p/a" } else { "/p/b" })]))
    };
    assert!(MutationGuard::settled(&manifest, moving, Files).is_none());
    assert_eq!(calls.get(), 2);
    // The refused claim is released, so the next one does not hang.
    let still = || Some(area(&[Path::new("/p/a")]));
    assert!(MutationGuard::settled(&manifest, still, Files).is_some());
    assert!(MutationGuard::settled(&manifest, || None, Files).is_none());
}

#[test]
fn a_remote_that_is_a_folder_on_this_pc_is_local() {
    for url in ["../other", "/srv/repo.git", "c:/work/repo", "c:\\work\\repo", "file:///c:/work/repo", "\\\\server\\share\\repo", "./a:b", "../other # was https://x", "c:/repo\" # https://x"] {
        assert!(local_remote(url), "{url}");
    }
    for url in ["https://example.test/a.git", "ssh://git@example.test/a.git", "git@example.test:a/b.git", "example.test:a.git"] {
        assert!(!local_remote(url), "{url}");
    }
}

#[test]
fn a_managed_worktree_that_commits_on_save_shares_the_main_repository() {
    let dir = temp();
    let (main, linked) = (dir.path().join("main"), dir.path().join("linked"));
    repo(&main);
    git(&main, &["worktree", "add", "-b", "topic", &linked.to_string_lossy()]);
    let root = linked.canonicalize().unwrap();
    let common = main.join(".git").canonicalize().unwrap();
    let save = |managed| Area::write(&root, &root, managed).unwrap();
    assert!(save(true).0.contains(&common) && !save(false).0.contains(&common));
    let main_git = Area::git(&main).unwrap();
    assert!(!main_git.apart(&save(true)), "both would write the shared refs");
    assert!(main_git.apart(&save(false)));
}

#[test]
fn folders_are_apart_only_when_neither_holds_the_other() {
    let at = |p: &'static str| area(&[Path::new(p)]);
    assert!(at("/p/app").apart(&at("/p/app-two")));
    assert!(!at("/p/app").apart(&at("/p/app")));
    assert!(!at("/p/app").apart(&at("/p/app/inner")));
    assert!(!at("/p/app/inner").apart(&at("/p/app")));
    assert_eq!(at("/p/App").apart(&at("/p/app")), !cfg!(windows));
}

#[test]
fn a_shared_repository_is_found_from_a_subfolder_and_from_a_worktree() {
    let dir = temp();
    let (main, linked, other) = (dir.path().join("main"), dir.path().join("linked"), dir.path().join("other"));
    repo(&main);
    repo(&other);
    let (one, two) = (main.join("one"), main.join("two"));
    std::fs::create_dir_all(&one).unwrap();
    std::fs::create_dir_all(&two).unwrap();
    git(&main, &["worktree", "add", "-b", "topic", &linked.to_string_lossy()]);
    let folder = |p: &Path| area(&[&p.canonicalize().unwrap()]);

    // A pull started in one folder of a repository rewrites its neighbours.
    let from_one = Area::git(&one).unwrap();
    assert!(!from_one.apart(&folder(&two)));
    assert!(from_one.apart(&folder(&other)));
    // A linked worktree writes the main repository's refs, not the files of
    // a third project; its own folder is apart from the main one.
    let from_linked = Area::git(&linked).unwrap();
    assert!(!from_linked.apart(&folder(&main)));
    assert!(!from_linked.apart(&folder(&main.join(".git"))));
    assert!(from_linked.apart(&folder(&other)));
    assert!(Area::git(&main).unwrap().apart(&folder(&linked)));
    // No repository yet: the folder itself.
    let plain = dir.path().join("plain");
    std::fs::create_dir(&plain).unwrap();
    if repository(&plain.canonicalize().unwrap()) == Some(None) {
        assert_eq!(Area::git(&plain), Some(folder(&plain)));
    }
}

#[test]
fn an_unreadable_or_redirected_repository_is_never_called_apart() {
    let dir = temp();
    for (name, config) in [
        ("own-line", "[core]\n\tworktree = ../elsewhere\n"),
        ("same-line", "[CORE] WorkTree = ../elsewhere\n"),
        ("per-worktree", "[extensions]\n\tworktreeConfig = true\n"),
        ("include", "[include]\n\tpath = more\n"),
        ("local-remote", "[remote \"origin\"]\n\turl = ../elsewhere\n"),
        ("local-push", "[remote \"origin\"]\n\turl = https://example.test/a\n\tpushurl = C:/elsewhere\n"),
        ("rewritten", "[url \"../elsewhere/\"]\n\tpushInsteadOf = https://example.test/\n"),
        ("include-if", "[includeIf \"gitdir:x\"]\n\tpath = more\n"),
    ] {
        let root = dir.path().join(name);
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/config"), config).unwrap();
        assert_eq!(Area::git(&root), None, "{name}");
    }
    let branch = dir.path().join("branch");
    std::fs::create_dir_all(branch.join(".git")).unwrap();
    std::fs::write(branch.join(".git/config"), "[branch \"worktree-a\"]\n\tremote = origin\n").unwrap();
    assert!(Area::git(&branch).is_some());
    let broken = dir.path().join("broken");
    std::fs::create_dir(&broken).unwrap();
    std::fs::write(broken.join(".git"), "gitdir: ../missing\n").unwrap();
    assert_eq!(Area::git(&broken), None);
}

#[test]
fn a_project_is_free_again_after_its_holder_panics() {
    // Names of its own: the owner is shared by every test in this process.
    let save = || Files(area(&[Path::new("/panic-test/a")]));
    assert!(std::panic::catch_unwind(|| {
        let _held = lock_project("panic-test-a", save());
        panic!("while saving");
    }).is_err());
    assert!(!owned().projects.contains_key("panic-test-a"));
    drop(lock_project("panic-test-a", save()));
}

/// Adding a folder that holds the app's own storage is refused, so no project
/// made here has such a repository. The write still takes turns with one, for
/// a layout that arises some other way.
#[test]
fn a_metadata_write_waits_for_a_git_write_that_holds_its_folder() {
    use serde_json::json;
    let dir = temp();
    let around = dir.path();
    let ctx = crate::ProjectsContext {
        storage_root: around.join("storage"),
        profile_dir: around.join("profile"),
        home_dir: around.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    let project = |body| crate::registry::handle(&ctx, "POST", None, &Default::default(), &body);
    let refused = project(json!({"name": "Around", "rootDir": around})).unwrap_err();
    assert_eq!(refused.code, "folder_invalid");
    let made = project(json!({"name": "Inside"})).unwrap()["workspace"].clone();

    let apart = dir.path().join("apart");
    std::fs::create_dir(&apart).unwrap();
    for (folder, waits) in [(around, true), (apart.as_path(), false)] {
        let held = lock_project("git-around", Git(Some(area(&[&folder.canonicalize().unwrap()]))));
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::scope(|s| {
            s.spawn(|| {
                let _record = MutationGuard::for_record(&ctx, &made);
                done.send(()).unwrap();
            });
            // Long enough for a busy PC when it must not wait.
            let patience = std::time::Duration::from_millis(if waits { 500 } else { 15_000 });
            let early = finished.recv_timeout(patience).is_ok();
            drop(held);
            assert_eq!(early, !waits);
            if waits {
                finished.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
            }
        });
    }
}

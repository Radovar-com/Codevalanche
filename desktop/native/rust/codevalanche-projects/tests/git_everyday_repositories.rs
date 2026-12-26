//! Ordinary repositories that Changes and staging have to work with.
use codevalanche_projects::{git, ProjectsContext};
use serde_json::json;
use std::{collections::BTreeMap, io::Write, path::{Path, PathBuf}, process::{Command, Stdio}};

fn g(root: &Path, args: &[&str], input: Option<&[u8]>) -> String {
    let mut c = Command::new("git");
    for (k, _) in std::env::vars_os() { if k.to_string_lossy().starts_with("GIT_") { c.env_remove(k); } }
    let mut child = c.current_dir(root).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(input.unwrap_or_default()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}
fn repo(dir: &Path, name: &str) -> PathBuf {
    let root = dir.join(name);
    std::fs::create_dir(&root).unwrap();
    g(&root, &["init", "-q", "-b", "main"], None);
    std::fs::write(root.join("a.txt"), "1\n").unwrap();
    g(&root, &["add", "."], None);
    g(&root, &["commit", "-qm", "1"], None);
    root
}

#[cfg(target_os = "linux")]
#[test]
fn a_tracked_name_that_is_not_utf8_does_not_stop_staging_another_file() {
    use std::os::unix::ffi::OsStrExt;
    let dir = tempfile::tempdir().unwrap();
    let root = repo(dir.path(), "work");
    std::fs::write(root.join(std::ffi::OsStr::from_bytes(b"caf\xe9.txt")), "x\n").unwrap();
    g(&root, &["add", "."], None);
    g(&root, &["commit", "-qm", "2"], None);
    std::fs::write(root.join("b.txt"), "b\n").unwrap();
    git::run(&root, &["add", "-A"]).map_err(|e| e.message).unwrap();
}

#[test]
fn a_partial_clone_shows_its_changes_and_its_history() {
    let dir = tempfile::tempdir().unwrap();
    let origin = repo(dir.path(), "origin");
    g(&origin, &["config", "uploadpack.allowFilter", "true"], None);
    g(&origin, &["config", "uploadpack.allowAnySHA1InWant", "true"], None);
    for text in ["2\n", "3\n"] {
        std::fs::write(origin.join("a.txt"), text).unwrap();
        g(&origin, &["commit", "-qam", text.trim()], None);
    }
    // `git clone --filter` marks the remote; it writes no extensions.partialClone.
    g(dir.path(), &["clone", "-q", "--filter=blob:none", &format!("file://{}", origin.display()), "work"], None);
    let root = dir.path().join("work");
    let status = git::status(&root).map(|_| ()).map_err(|e| (e.status, e.message));
    assert_eq!(status, Ok(()), "clean");
    g(&root, &["reset", "-q", "--soft", "HEAD~1"], None);
    let status = git::status(&root).map(|_| ()).map_err(|e| (e.status, e.message));
    assert_eq!(status, Ok(()), "after git reset --soft HEAD~1 the Changes view must open");
}

/// The index is really this large; its files are marked `skip-worktree`.
#[test]
fn a_repository_with_very_many_files_can_be_read_and_staged() {
    let dir = tempfile::tempdir().unwrap();
    let root = repo(dir.path(), "work");
    let id = g(&root, &["rev-parse", "HEAD:a.txt"], None);
    let names = (0..160_000).map(|i| format!("packages/component-library-{}/src/features/module/file_{i}.tsx", i % 900)).collect::<Vec<_>>();
    let list = names.iter().map(|n| format!("100644 {} 0\t{n}\n", id.trim())).collect::<String>();
    g(&root, &["update-index", "--index-info"], Some(list.as_bytes()));
    g(&root, &["update-index", "--skip-worktree", "--stdin"], Some(names.join("\n").as_bytes()));
    // Its size, 16384, is written like the mode of a repository inside.
    std::fs::write(root.join("logo.bin"), vec![7u8; 16384]).unwrap();
    g(&root, &["add", "logo.bin"], None);
    g(&root, &["commit", "-qm", "large"], None);
    std::fs::write(root.join("b.txt"), "b\n").unwrap();
    let add = git::run(&root, &["add", "-A"]).map(|_| ()).map_err(|e| e.message);
    let status = git::status(&root).map(|_| ()).map_err(|e| e.message);
    assert_eq!((add, status), (Ok(()), Ok(())));

    // A commit of one ticked file says whether the rest of the index stayed.
    for (key, value) in [("user.name", "t"), ("user.email", "t@t")] {
        g(&root, &["config", key, value], None);
    }
    std::fs::write(root.join("c.txt"), "c\n").unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"), profile_dir: dir.path().join("profile"), home_dir: dir.path().join("home"),
        tenant_id: "fixture".into(), owner_id: "owner".into(), now: "2026-10-28T00:00:00.000Z".into(), authorization: None,
    };
    let m = json!({"rootDir": root, "id": "fixture", "gitInitialized": true});
    let token = git::status(&root).map_err(|e| e.message).unwrap()["statusToken"].clone();
    let body = json!({"action": "commit", "message": "one", "paths": ["c.txt"], "statusToken": token});
    git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &body).map_err(|e| e.message).unwrap();
    assert_eq!(g(&root, &["show", "--name-only", "--format=", "HEAD"], None).trim(), "c.txt");
    assert_eq!(g(&root, &["diff", "--cached", "--name-only"], None).trim(), "b.txt");
}

use super::super::private_tests::{git, plain, project};
use super::files::{sweep, PREFIX};
use super::*;
use std::sync::{atomic::AtomicBool, Barrier};

const ROUTE: &str = "/api/codevalanche/workspaces/[workspaceId]/git";

fn request(root: &Path, depth: usize) -> ProjectsResult<Arc<Folder>> {
    let effective = Settings::new();
    let until = Instant::now() + std::time::Duration::from_secs(30);
    open(root, &Request { effective: &effective, until, trusted: false, depth })
}

#[test]
fn one_request_has_one_folder_and_two_requests_have_two() {
    let dir = project();
    let root = dir.path().join("work");
    let both = Barrier::new(2);
    let one = || {
        crate::read_scope::serve("GET", ROUTE, Arc::new(AtomicBool::new(false)), || {
            let first = request(&root, 0).unwrap();
            assert!(Arc::ptr_eq(&first, &request(&root, 0).unwrap()));
            both.wait();
            assert_eq!(super::super::run(&root, &["status", "--porcelain"]).unwrap(), "");
            first.path().to_path_buf()
        })
    };
    let (a, b) = std::thread::scope(|s| {
        let other = s.spawn(one);
        (one(), other.join().unwrap())
    });
    assert_ne!(a, b);
    assert!(!a.exists() && !b.exists(), "a folder is left behind");
}

#[test]
fn what_is_not_known_is_never_no_changes() {
    for (key, value) in [
        ("extensions.futureThing", "true"),
        ("core.autocrlf", "input\n[filter]"),
        ("core.eol", "sometimes"),
        ("diff.renames", "x"),
    ] {
        let dir = project();
        let root = dir.path().join("work");
        git(&root, &["config", key, value]);
        let read = super::super::status_entries(&root);
        let code = read.err().map(|e| e.code);
        // Git's own refusal, for a value that plain Git refuses here too.
        let by_git = code.as_deref() == Some("git_command_failed") && !plain(&root, &["status"]).status.success();
        assert!(by_git || code.as_deref() == Some("git_inspection_failed"), "{key}: {code:?}");
    }
    let dir = project();
    assert!(request(&dir.path().join("work"), DEPTH + 1).is_err());
}

#[test]
fn a_missing_older_version_leaves_the_rest_of_the_answer() {
    let dir = project();
    let root = dir.path().join("work");
    let id = super::super::run(&root, &["rev-parse", "HEAD:note.txt"]).unwrap();
    std::fs::write(root.join("note.txt"), "again\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["config", "core.repositoryFormatVersion", "1"]);
    git(&root, &["config", "extensions.partialClone", "web"]);
    let object = root.join(".git/objects").join(&id[..2]).join(id[2..].trim());
    std::fs::rename(&object, dir.path().join("kept")).unwrap();
    let answer = super::super::status(&root).unwrap();
    assert_eq!(answer["staged"][0]["path"], "note.txt");
    assert!(answer["diffTotals"].is_null(), "{answer}");
    let staged = || super::super::diff(&root, "note.txt", "staged", false).unwrap_err();
    assert_eq!(staged().code, "git_inspection_failed");
    // A damaged version is not a missing one.
    std::fs::write(&object, "damaged").unwrap();
    assert_eq!(staged().code, "git_command_failed", "{}", staged().message);
}

#[test]
fn the_name_of_a_remote_can_be_any_bytes() {
    assert!(settings(b"remote.caf\xe9.promisor\ntrue\0").unwrap().contains_key("partial"));
    assert!(!settings(b"remote.web.promisor\nfalse\0").unwrap().contains_key("partial"));
}

#[cfg(windows)]
#[test]
fn a_file_that_another_program_has_open_is_tried_again() {
    use super::files::again;
    let left = std::cell::Cell::new(2);
    let act = || {
        left.set(left.get() - 1);
        if left.get() >= 0 { Err(std::io::Error::from_raw_os_error(32)) } else { Ok(()) }
    };
    again(act).unwrap();
    // Any other error is the answer.
    assert!(again(|| -> std::io::Result<()> { Err(ErrorKind::NotFound.into()) }).is_err());
}

#[test]
fn a_sweep_takes_only_what_a_stopped_app_left() {
    let parent = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("exclude"), "kept").unwrap();
    let make = |name: &str, says: &str| {
        let path = parent.path().join(format!("{PREFIX}{name}"));
        std::fs::create_dir_all(path.join("refs")).unwrap();
        std::fs::write(path.join("config"), "x").unwrap();
        std::fs::write(path.join("owner"), says).unwrap();
        path
    };
    let gone = make("gone", &format!("{PREFIX}gone"));
    let other = make("other", "somebody else");
    let used = make("used", &format!("{PREFIX}used"));
    let lock = File::options().write(true).open(used.join("owner")).unwrap();
    lock.try_lock().unwrap();
    let more = make("more", &format!("{PREFIX}more"));
    std::fs::write(more.join("somebody's file"), "x").unwrap();
    let linked = make("linked", &format!("{PREFIX}linked"));
    link(outside.path(), &linked.join("info"));
    sweep(parent.path());
    assert!(!gone.exists());
    assert!(other.join("config").exists() && used.join("config").exists());
    assert!(more.join("somebody's file").exists());
    assert_eq!(std::fs::read(outside.path().join("exclude")).unwrap(), b"kept");
}

/// `at` becomes a link to `to`, of the kind that needs no permission.
fn link(to: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(to, at).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(at).arg(to)
        .output().unwrap().status.success());
}

#[test]
fn a_folder_that_could_not_be_emptied_waits_for_the_next_start() {
    let parent = tempfile::tempdir().unwrap();
    let name = format!("{PREFIX}left");
    let path = parent.path().join(&name);
    std::fs::create_dir_all(path.join("objects/ab")).unwrap();
    std::fs::write(path.join("objects/ab").join("c".repeat(38)), "x").unwrap();
    std::fs::write(path.join("owner"), &name).unwrap();
    // Stands for a file another program still holds open on Windows.
    std::fs::write(path.join("held"), "x").unwrap();
    drop(Owned { path: path.clone(), lock: Some(File::open(path.join("owner")).unwrap()) });
    assert!(!path.join("objects").exists() && path.join("owner").exists());
    std::fs::remove_file(path.join("held")).unwrap();
    sweep(parent.path());
    assert!(!path.exists());
}

#[test]
fn a_folder_in_the_place_of_a_file_is_not_an_empty_one() {
    for name in ["exclude", "attributes", "grafts"] {
        let dir = project();
        let root = dir.path().join("work");
        let _ = std::fs::remove_file(root.join(".git/info").join(name));
        std::fs::create_dir_all(root.join(".git/info").join(name)).unwrap();
        let code = request(&root, 0).err().map(|e| e.code);
        // Some versions of Git refuse a folder named `exclude` themselves.
        let by_git = code.as_deref() == Some("git_command_failed") && !plain(&root, &["status"]).status.success();
        assert!(by_git || code.as_deref() == Some("git_inspection_failed"), "{name}: {code:?}");
    }
    let dir = project();
    let root = dir.path().join("work");
    std::fs::create_dir(root.join(".git/shallow")).unwrap();
    assert!(request(&root, 0).is_err());
}

#[test]
fn the_first_commit_of_a_shallow_clone_is_shown() {
    let dir = project();
    let root = dir.path().join("work");
    std::fs::write(root.join("note.txt"), "second\n").unwrap();
    git(&root, &["commit", "-qam", "second"]);
    let url = format!("file://{}{}", if cfg!(windows) { "/" } else { "" }, git_path(&root).replace('\\', "/"));
    git(dir.path(), &["clone", "-q", "--depth", "1", &url, "short"]);
    let shown = super::super::run(&dir.path().join("short"), &["show", "--format=%H", "HEAD", "--"]).unwrap();
    assert!(shown.contains("new file mode") && shown.contains("+second"), "{shown}");
}

#[test]
fn only_the_shared_index_in_use_is_copied() {
    let dir = project();
    let root = dir.path().join("work");
    git(&root, &["update-index", "--split-index"]);
    std::fs::write(root.join(".git/sharedindex.old"), "x").unwrap();
    std::fs::write(root.join("more.txt"), "x\n").unwrap();
    git(&root, &["add", "more.txt"]);
    let folder = request(&root, 0).unwrap();
    let shared = std::fs::read_dir(folder.path()).unwrap().flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("sharedindex.")).count();
    assert_eq!(shared, 1);
    assert!(!folder.path().join("sharedindex.old").exists());
    assert_eq!(super::super::run(&root, &["status", "--porcelain"]).unwrap(), "A  more.txt\n");
}

#[test]
fn a_read_of_the_files_adds_no_object_to_the_project() {
    let dir = project();
    let root = dir.path().join("work");
    for folder in ["in", "out/deep"] {
        std::fs::create_dir_all(root.join(folder)).unwrap();
        std::fs::write(root.join(folder).join("a.txt"), "1\n").unwrap();
    }
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "two"]);
    git(&root, &["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
    std::fs::write(root.join("in/a.txt"), "2\n").unwrap();
    git(&root, &["add", "in/a.txt"]);
    std::fs::write(root.join("in/a.txt"), "3\n").unwrap();
    let count = |folder: &Path| -> usize {
        std::fs::read_dir(folder).unwrap().flatten().filter(|e| e.path().is_dir())
            .map(|e| std::fs::read_dir(e.path()).unwrap().count()).sum()
    };
    let before = count(&root.join(".git/objects"));
    let args = ["ls-files", "--modified"];
    assert_eq!(super::super::run(&root, &args).unwrap(), "in/a.txt\n");
    assert_eq!(count(&root.join(".git/objects")), before);
    git(&root, &args);
    assert!(count(&root.join(".git/objects")) > before, "plain Git adds none either");
}

#[test]
fn a_large_index_is_searched_across_its_pieces() {
    let dir = tempfile::tempdir().unwrap();
    for at in [0, (1 << 18) - 2, (1 << 18) - 4, 300_000, 599_996] {
        let mut bytes = vec![7u8; 600_000];
        bytes[at..at + 4].copy_from_slice(&[0, 0, 0xe0, 0]);
        let (from, to) = (dir.path().join("from"), dir.path().join(format!("to-{at}")));
        std::fs::write(&from, &bytes).unwrap();
        assert!(copy(&from, &to).unwrap(), "{at}");
        assert_eq!(std::fs::read(&to).unwrap(), bytes);
    }
}

#[test]
fn nothing_behind_a_link_is_read_as_a_nested_repository() {
    let dir = tempfile::tempdir().unwrap();
    let top = dir.path().join("top");
    // `mklink` reads a `/` inside a path as the start of an option.
    let inner = top.join("a").join("in");
    std::fs::create_dir_all(&inner).unwrap();
    link(&top, &top.join("b"));
    assert!(physical_inside(&top, "a/in").unwrap());
    assert!(!physical_inside(&top, "none/in").unwrap());
    assert!(physical_inside(&top, "b/a/in").is_err());
    link(&inner, &top.join("replaced"));
    assert!(physical_inside(&top, "replaced").is_err());
}

#[test]
fn a_settled_file_is_read_again_only_after_a_change() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("large.bin");
    let hash = |text: &str| format!("{:x}", Sha256::digest(text.as_bytes()));
    let write = |text: &str, seconds: u64| {
        std::fs::write(&path, text).unwrap();
        let file = File::options().write(true).open(&path).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(seconds)).unwrap();
    };
    let until = Instant::now() + std::time::Duration::from_secs(60);
    let over = Instant::now();
    write("first", 1_700_000_000);
    assert!(file_is(&path, &hash("first"), 5, over).unwrap().is_none(), "no time left counts as changed");
    assert!(file_is(&path, &hash("first"), 5, until).unwrap().is_some());
    // Known now, so an answer needs no time.
    assert!(file_is(&path, &hash("first"), 5, over).unwrap().is_some());
    assert!(file_is(&path, &hash("other"), 5, until).unwrap().is_none());
    write("again", 1_700_000_001);
    assert!(file_is(&path, &hash("first"), 5, until).unwrap().is_none());
    // One that needed more than twice this time is left for later.
    let seen = Seen::of(&path).unwrap();
    remember(&path, &hash("again"), &seen, Compared::Unfinished(Instant::now(), Duration::from_secs(100)));
    assert!(file_is(&path, &hash("again"), 5, until).unwrap().is_none(), "read again with no more time");
    remember(&path, &hash("again"), &seen, Compared::Unfinished(Instant::now(), Duration::from_secs(1)));
    assert!(file_is(&path, &hash("again"), 5, until).unwrap().is_some());
    std::fs::remove_file(&path).unwrap();
    assert!(file_is(&path, &hash("again"), 5, until).unwrap().is_none());
}

#[test]
fn an_edit_after_the_content_was_compared_is_noticed() {
    let dir = project();
    let root = dir.path().join("work");
    let (file, content) = (root.join("a.bin"), "large");
    let pointer = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{:x}\nsize 5\n", Sha256::digest(content.as_bytes()));
    std::fs::write(root.join(".gitattributes"), "*.bin filter=lfs -text\n").unwrap();
    std::fs::write(&file, pointer).unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "lfs"]);
    git(&root, &["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
    std::fs::write(&file, content).unwrap();
    crate::read_scope::serve("GET", ROUTE, Arc::new(AtomicBool::new(false)), || {
        assert_eq!(super::super::run(&root, &["status", "--porcelain"]).unwrap(), "");
        assert_eq!(crate::read_scope::unsettled(), None);
        std::fs::write(&file, "large, edited").unwrap();
        assert!(crate::read_scope::unsettled().is_some());
    });
    assert_eq!(super::super::run(&root, &["status", "--porcelain"]).unwrap(), " M a.bin\n");
}

#[test]
fn a_write_ends_what_an_earlier_read_kept() {
    let dir = project();
    let root = dir.path().join("work");
    let run = |args: &[&str]| super::super::run(&root, args).unwrap();
    let staged = ["diff", "--cached", "--numstat"];
    crate::read_scope::serve("GET", ROUTE, Arc::new(AtomicBool::new(false)), || {
        std::fs::write(root.join("note.txt"), "other\n").unwrap();
        assert_eq!(run(&staged), "");
        run(&["add", "-A"]);
        assert_eq!(run(&staged), "1\t1\tnote.txt\n");
        run(&["reset", "--quiet", "HEAD"]);
        assert_eq!(run(&staged), "");
    });
}

#[test]
fn a_save_makes_its_commit_and_a_page_staged_meanwhile_stops_one() {
    let dir = project();
    let root = dir.path().join("work");
    std::fs::write(root.join(".git/codevalanche-managed-v1"), "codevalanche-managed-v1\n").unwrap();
    std::fs::write(root.join("note.txt"), "saved\n").unwrap();
    let commit = super::super::commit_snapshot(&root, "save", &["note.txt".into()]).unwrap();
    assert!(commit.is_some(), "the save made no commit");
    assert_eq!(super::super::run(&root, &["show", "HEAD:note.txt"]).unwrap(), "saved\n");

    crate::read_scope::one_read(|| {
        super::super::page_paths::assert_index_safe(&root).unwrap();
        std::fs::create_dir_all(root.join(".creator/pagini")).unwrap();
        std::fs::write(root.join(".creator/pagini/a.json"), "{}").unwrap();
        // Another program, so the app cannot know.
        git(&root, &["add", "-f", ".creator/pagini/a.json"]);
        let refused = super::super::page_paths::assert_index_safe(&root).unwrap_err();
        assert_eq!(refused.code, "private_page_staged");
    });
}

#[test]
fn a_folder_without_its_name_goes_only_when_it_is_old() {
    let parent = tempfile::tempdir().unwrap();
    let young = parent.path().join(format!("{PREFIX}young"));
    let old = parent.path().join(format!("{PREFIX}old"));
    for path in [&young, &old] {
        std::fs::create_dir(path).unwrap();
        std::fs::write(path.join("owner"), "").unwrap();
    }
    std::fs::write(old.join("sharedindex_x"), "x").unwrap();
    File::options().write(true).open(old.join("owner")).unwrap()
        .set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000)).unwrap();
    sweep(parent.path());
    assert!(young.exists() && !old.exists());
}

#[test]
fn names_in_a_patch_are_read_as_git_writes_them() {
    for path in ["a b", "ț\t\"x\"\\", "plain/name"] {
        for octal in [true, false] {
            let name = quoted("a/", path, octal);
            assert_eq!(unquoted(name.as_bytes()).unwrap(), format!("a/{path}").into_bytes());
        }
    }
    assert_eq!(quoted("b/", "ț", true), "\"b/\\310\\233\"");
    assert!(accepted("core.checkroundtripencoding", "SHIFT-JIS, UTF-8"));
    assert!(!accepted("core.bigfilethreshold", "1 [x]"));
}

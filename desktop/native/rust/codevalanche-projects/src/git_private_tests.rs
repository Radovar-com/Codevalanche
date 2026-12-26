//! A repository's own settings can name programs. The app's reads start none
//! of them, and still show every change. Each case also lets plain Git run,
//! to prove that the planted program does start there.
use super::*;
use sha2::{Digest, Sha256};
use std::sync::{atomic::AtomicBool, Arc};

const FILE: &str = "note.txt";
/// What the page asks for when a project opens, then its Changes panel.
const VIEWS: [&str; 5] = ["activity", "activity-git", "changes-count", "changes", ""];

pub(super) fn plain(root: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .current_dir(root)
        .env("GIT_CONFIG_GLOBAL", codevalanche_platform::NULL_DEVICE)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap()
}

pub(super) fn git(root: &Path, args: &[&str]) {
    let out = plain(root, args);
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

pub(super) fn repository(root: &Path) {
    std::fs::create_dir_all(root).unwrap();
    git(root, &["init", "-q", "-b", "main"]);
    std::fs::write(root.join(FILE), "first\n").unwrap();
    git(root, &["add", FILE]);
    git(root, &["commit", "-qm", "first"]);
}

pub(super) fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    repository(&dir.path().join("work"));
    dir
}

/// A command that leaves its name in `started` beside the project, and passes
/// a filtered file through unchanged.
fn trap(dir: &Path, name: &str) -> String {
    let slashes = |path: PathBuf| path.to_string_lossy().replace('\\', "/");
    let script = dir.join("trap.sh");
    let text = format!(
        "echo \"$1\" >> \"{}\"\nif [ \"$1\" = filter ]; then cat; fi\nexit 0\n",
        slashes(dir.join("started"))
    );
    std::fs::write(&script, text).unwrap();
    format!("sh \"{}\" {name}", slashes(script))
}

fn started(dir: &Path) -> BTreeSet<String> {
    let names = std::fs::read_to_string(dir.join("started")).unwrap_or_default();
    let _ = std::fs::remove_file(dir.join("started"));
    names.lines().map(str::to_owned).collect()
}

fn nothing_started(dir: &Path, when: &str) {
    let names = started(dir);
    assert!(
        names.is_empty(),
        "the planted program ran ({names:?}): {when}"
    );
}

const PLACES: [&str; 5] = [
    "local",
    "include",
    "include by folder",
    "include by branch",
    "worktree",
];

/// Sets repository configuration directly or by one of the indirect ways.
fn set(root: &Path, place: &str, key: &str, value: &str) {
    let included = |condition: &str| {
        git(root, &["config", "-f", ".git/more", key, value]);
        git(root, &["config", condition, "more"]);
    };
    match place {
        "local" => git(root, &["config", key, value]),
        "include" => included("include.path"),
        "include by folder" => included("includeIf.gitdir:**/.git.path"),
        "include by branch" => included("includeIf.onbranch:main.path"),
        _ => {
            git(root, &["config", "extensions.worktreeConfig", "true"]);
            git(root, &["config", "--worktree", key, value]);
        }
    }
}

fn attribute(root: &Path, driver: &str) {
    std::fs::create_dir_all(root.join(".git/info")).unwrap();
    std::fs::write(
        root.join(".git/info/attributes"),
        format!("*.txt filter={driver}\n"),
    )
    .unwrap();
}

/// The same bytes under another timestamp: Git reads the file again.
fn touch(file: &Path) {
    let file = std::fs::File::options().write(true).open(file).unwrap();
    file.set_modified(std::time::SystemTime::now() - Duration::from_secs(86_400))
        .unwrap();
}

fn request(work: impl FnOnce()) {
    let gone = Arc::new(AtomicBool::new(false));
    crate::read_scope::serve(
        "GET",
        "/api/codevalanche/workspaces/[workspaceId]/git",
        gone,
        work,
    );
}

fn view(dir: &Path, name: &str) -> ProjectsResult<Value> {
    let ctx = ProjectsContext {
        storage_root: dir.join("projects"),
        profile_dir: dir.join("profile"),
        home_dir: dir.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let m = json!({"rootDir": dir.join("work"), "id": "fixture", "gitInitialized": true});
    let q = if name.is_empty() {
        BTreeMap::new()
    } else {
        BTreeMap::from([("view".into(), name.into())])
    };
    let mut answer = None;
    request(|| answer = Some(handle(&ctx, &m, "GET", "git", &q, &Value::Null)));
    answer.unwrap()
}

fn open_every_view(dir: &Path, when: &str) {
    for name in VIEWS {
        let answer = view(dir, name);
        nothing_started(dir, &format!("{when}, view {name:?}"));
        assert!(
            answer.is_ok(),
            "{when}, view {name:?}: {:?}",
            answer.err().map(|e| e.message)
        );
    }
    crate::files::tree::ignored(&dir.join("work"));
    nothing_started(dir, &format!("{when}, file list"));
}

fn changed(dir: &Path) -> Vec<String> {
    let answer = view(dir, "changes").unwrap();
    answer["changes"]["unstaged"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn opening_a_project_starts_no_filter_and_still_shows_a_change() {
    let names = ["trap", "two.parts", "with space", "MiXed-1", "ț"];
    for (place, name) in PLACES.into_iter().zip(names) {
        let dir = project();
        let (dir, root) = (dir.path(), dir.path().join("work"));
        set(
            &root,
            place,
            &format!("filter.{name}.clean"),
            &trap(dir, "filter"),
        );
        set(&root, place, &format!("filter.{name}.required"), "true");
        attribute(
            &root,
            &if name.contains(' ') {
                "trap".into()
            } else {
                name.to_owned()
            },
        );
        if name.contains(' ') {
            // An attribute value ends at a space, so this name cannot be used.
            set(&root, place, "filter.trap.clean", &trap(dir, "filter"));
            set(&root, place, "filter.trap.required", "true");
        }
        touch(&root.join(FILE));
        open_every_view(dir, place);
        std::fs::write(root.join(FILE), "secon\n").unwrap();
        touch(&root.join(FILE));
        assert_eq!(changed(dir), [FILE], "{place}: the change is hidden");
        nothing_started(dir, place);
        plain(&root, &["status"]);
        assert!(
            started(dir).contains("filter"),
            "{place}: the fixture's filter never runs"
        );
    }
}

#[test]
fn opening_a_project_starts_no_filter_of_a_nested_repository() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    let (inner, deep) = (root.join("inner"), root.join("inner/deep"));
    repository(&inner);
    repository(&deep);
    git(&inner, &["add", "deep"]);
    git(&inner, &["commit", "-qm", "deep"]);
    git(&root, &["add", "inner"]);
    git(&root, &["commit", "-qm", "inner"]);
    for (folder, place) in [(&inner, "include"), (&deep, "local")] {
        set(folder, place, "filter.trap.clean", &trap(dir, "filter"));
        attribute(folder, "trap");
        touch(&folder.join(FILE));
        open_every_view(dir, "nested");
        plain(&root, &["status"]);
        assert!(
            started(dir).contains("filter"),
            "the fixture's nested filter never runs"
        );
    }
    std::fs::write(deep.join(FILE), "secon\n").unwrap();
    assert_eq!(
        changed(dir),
        ["inner"],
        "a change inside a nested repository is hidden"
    );
    nothing_started(dir, "nested, changed");
}

#[test]
fn a_missing_object_starts_no_planted_transport() {
    for place in ["local", "include", "worktree"] {
        let dir = project();
        let (dir, root) = (dir.path(), dir.path().join("work"));
        git(&root, &["config", "core.repositoryFormatVersion", "1"]);
        git(&root, &["config", "extensions.partialClone", "trap"]);
        set(&root, place, "remote.trap.promisor", "true");
        set(
            &root,
            place,
            "remote.trap.url",
            &root.to_string_lossy().replace('\\', "/"),
        );
        set(
            &root,
            place,
            "remote.trap.uploadpack",
            &trap(dir, "transport"),
        );
        let tree = String::from_utf8(plain(&root, &["rev-parse", "HEAD^{tree}"]).stdout).unwrap();
        let (folder, name) = tree.trim().split_at(2);
        let object = root.join(".git/objects").join(folder).join(name);
        std::fs::rename(object, dir.join("kept")).unwrap();
        for name in VIEWS {
            let _ = view(dir, name);
            nothing_started(dir, &format!("{place}, view {name:?}"));
        }
        plain(&root, &["diff", "--cached"]);
        assert!(
            started(dir).contains("transport"),
            "{place}: the fixture's transport never runs"
        );
    }
}

/// Every kind of patch, with a nested repository whose settings name a diff
/// program.
#[test]
fn a_patch_starts_no_program_of_a_nested_repository() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    let inner = root.join("inner");
    repository(&inner);
    git(&root, &["add", "inner"]);
    git(&root, &["commit", "-qm", "inner"]);
    std::fs::write(inner.join(FILE), "second\n").unwrap();
    git(&inner, &["commit", "-qam", "second"]);
    git(&root, &["commit", "-qam", "moved"]);
    git(&root, &["config", "diff.submodule", "diff"]);
    set(&inner, "include", "diff.trap.command", &trap(dir, "extdiff"));
    std::fs::create_dir_all(inner.join(".git/info")).unwrap();
    std::fs::write(inner.join(".git/info/attributes"), "*.txt diff=trap\n").unwrap();
    std::fs::write(inner.join(FILE), "third\n").unwrap();
    for args in [
        &["diff", "--binary"][..],
        &["diff", "--binary", "HEAD~1", "--"],
        &["diff", "--binary", "HEAD~1", "HEAD", "--"],
        &["diff-tree", "--root", "-r", "-p", "HEAD", "--"],
        &["show", "HEAD"],
    ] {
        let patch = run(&root, args).unwrap();
        nothing_started(dir, &format!("{args:?}"));
        assert!(patch.contains("+Subproject commit "), "{args:?}: {patch}");
    }
    plain(&root, &["diff"]);
    assert!(started(dir).contains("extdiff"), "the fixture's program never runs");
}

/// The private folder gives the answers plain Git gives.
#[test]
fn every_read_says_what_git_says() {
    type Change = fn(&Path);
    let inner = "in ner ț";
    let changes: [(&str, Change); 5] = [
        ("clean", |_| {}),
        ("changed", |r| std::fs::write(r.join(FILE), "other\n").unwrap()),
        ("new file", |r| std::fs::write(r.join("new"), "new\n").unwrap()),
        ("new commit", |r| git(r, &["commit", "-q", "--allow-empty", "-m", "2"])),
        ("new commit and changed", |r| {
            git(r, &["commit", "-q", "--allow-empty", "-m", "2"]);
            std::fs::write(r.join(FILE), "other\n").unwrap();
        }),
    ];
    let mut cases = vec![];
    for (what, change) in changes {
        for ignore in ["", "all", "dirty", "untracked", "none"] {
            let dir = project();
            let root = dir.path().join("work");
            let around = |text: &str| {
                for name in ["before", "zz"] {
                    std::fs::write(root.join(name), text).unwrap();
                }
            };
            around("a\n");
            repository(&root.join(inner));
            let word = if ignore.is_empty() { String::new() } else { format!("\tignore = {ignore}\n") };
            let module = format!("[submodule \"m\"]\n\tpath = {inner}\n\turl = ./m\n{word}");
            std::fs::write(root.join(".gitmodules"), module).unwrap();
            git(&root, &["add", "."]);
            git(&root, &["commit", "-qm", "nested"]);
            change(&root.join(inner));
            around("b\n");
            cases.push((format!("nested, {what}, ignore {ignore:?}"), dir));
        }
    }
    let others: [(&str, Change); 10] = [
        ("clean", |_| {}),
        ("names, renames and excluded files", |r| {
            std::fs::write(r.join("old"), "one\ntwo\nthree\n").unwrap();
            git(r, &["add", "."]);
            git(r, &["commit", "-qm", "old"]);
            git(r, &["mv", "old", "nou ț é"]);
            std::fs::write(r.join(FILE), "other\n").unwrap();
            std::fs::write(r.join("x.tmp"), "x").unwrap();
            std::fs::write(r.join("y"), "y").unwrap();
            std::fs::create_dir_all(r.join(".git/info")).unwrap();
            std::fs::write(r.join(".git/info/exclude"), "*.tmp\n").unwrap();
        }),
        ("line ends", |r| {
            git(r, &["config", "core.eol", "crlf"]);
            std::fs::create_dir_all(r.join(".git/info")).unwrap();
            std::fs::write(r.join(".git/info/attributes"), "*.txt text\n").unwrap();
            std::fs::write(r.join(FILE), "first\r\n").unwrap();
        }),
        ("renames off", |r| {
            git(r, &["config", "status.renames", "false"]);
            git(r, &["config", "diff.renames", "false"]);
            git(r, &["mv", FILE, "moved"]);
        }),
        ("conflict", |r| {
            git(r, &["checkout", "-qb", "other"]);
            std::fs::write(r.join(FILE), "other\n").unwrap();
            git(r, &["commit", "-qam", "other"]);
            git(r, &["checkout", "-q", "main"]);
            std::fs::write(r.join(FILE), "main\n").unwrap();
            git(r, &["commit", "-qam", "main"]);
            assert!(!plain(r, &["merge", "other"]).status.success());
        }),
        ("split index", |r| {
            git(r, &["update-index", "--split-index"]);
            std::fs::write(r.join(FILE), "other\n").unwrap();
        }),
        ("sparse", |r| {
            std::fs::create_dir_all(r.join("far/deep")).unwrap();
            std::fs::write(r.join("far/deep/f"), "f\n").unwrap();
            git(r, &["add", "."]);
            git(r, &["commit", "-qm", "far"]);
            git(r, &["sparse-checkout", "init", "--cone"]);
            std::fs::write(r.join(FILE), "other\n").unwrap();
        }),
        ("detached", |r| git(r, &["checkout", "-q", "--detach"])),
        ("encodings", |r| git(r, &["config", "core.checkRoundtripEncoding", "SHIFT-JIS, UTF-16"])),
        ("staged only", |r| {
            std::fs::write(r.join(FILE), "other\n").unwrap();
            git(r, &["add", FILE]);
        }),
    ];
    for (what, change) in others {
        let dir = project();
        change(&dir.path().join("work"));
        cases.push((what.to_owned(), dir));
    }
    for (what, dir) in &cases {
        let root = dir.path().join("work");
        for args in [
            &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"][..],
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            &["diff", "--find-renames", "--binary", "--"],
            &["diff", "--cached", "--find-renames", "--binary", "--"],
            &["diff", "--numstat", "-z", "--"],
            &["diff", "--name-only", "-z", "--"],
            &["diff", "--find-renames", "--binary", "HEAD", "--"],
            &["diff-tree", "--root", "-r", "--no-commit-id", "-p", "--binary", "HEAD", "--"],
            &["show", "--format=%H", "--binary", "HEAD"],
        ] {
            let own = String::from_utf8_lossy(&plain(&root, args).stdout).into_owned();
            assert_eq!(run(&root, args).unwrap(), own, "{what}: {args:?}");
        }
    }
}

#[test]
fn a_read_never_writes_the_index_of_the_project() {
    let dir = project();
    let root = dir.path().join("work");
    let index = root.join(".git/index");
    for args in [&["status"][..], &["diff"], &["diff", "HEAD", "--"], &["diff", "--numstat"]] {
        touch(&root.join(FILE));
        let before = std::fs::read(&index).unwrap();
        run(&root, args).unwrap();
        assert!(std::fs::read(&index).unwrap() == before, "{args:?} wrote the project's index");
        git(&root, &["update-index", "--refresh"]);
    }
}

/// Git finds a change made in the moment of the last index write only by the
/// index's own date, so the copy keeps it.
#[test]
fn a_change_in_the_same_moment_as_the_index_is_seen() {
    let dir = project();
    let root = dir.path().join("work");
    let at = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let date = |file: &Path| {
        std::fs::File::options().write(true).open(file).unwrap().set_modified(at).unwrap()
    };
    git(&root, &["config", "core.trustctime", "false"]);
    date(&root.join(FILE));
    git(&root, &["update-index", "--refresh"]);
    std::fs::write(root.join(FILE), "secon\n").unwrap();
    date(&root.join(FILE));
    date(&root.join(".git/index"));
    assert_eq!(changed(dir.path()), [FILE]);
}

/// The pointer in the index names the size and the SHA-256 of the file.
#[test]
fn git_lfs_knows_an_unchanged_file_without_its_program() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    let content = b"binary";
    let pointer = format!(
        "version https://git-lfs.github.com/spec/v1\noid sha256:{:x}\nsize {}\n",
        Sha256::digest(content),
        content.len()
    );
    std::fs::write(root.join(".gitattributes"), "*.bin filter=lfs -text\n").unwrap();
    std::fs::write(root.join("a.bin"), pointer).unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "lfs"]);
    git(&root, &["config", "filter.lfs.clean", &trap(dir, "filter")]);
    let show = |bytes: &[u8]| {
        std::fs::write(root.join("a.bin"), bytes).unwrap();
        touch(&root.join("a.bin"));
        let files = changed(dir);
        nothing_started(dir, "Git LFS");
        files
    };
    assert_eq!(show(content), [""; 0]);
    assert_eq!(show(b"BINARY"), ["a.bin"], "another content of the same size");
    assert_eq!(show(b"longer than before"), ["a.bin"]);
    // A status knows another size without reading; a patch needs the content.
    plain(&root, &["diff"]);
    assert!(started(dir).contains("filter"), "the fixture's filter never runs");
}

/// In a project with its own filter: the staged version is committed, the
/// file's newer one stays a change, and a merge keeps both its parents.
#[test]
fn a_commit_of_the_staged_files_starts_no_filter() {
    for merge in [false, true] {
        let dir = project();
        let (dir, root) = (dir.path(), dir.path().join("work"));
        if merge {
            git(&root, &["switch", "-qc", "side"]);
            git(&root, &["commit", "-q", "--allow-empty", "-m", "side"]);
            git(&root, &["switch", "-q", "main"]);
            git(&root, &["merge", "-q", "--no-ff", "--no-commit", "side"]);
        }
        std::fs::write(root.join(FILE), "staged\n").unwrap();
        git(&root, &["add", FILE]);
        git(&root, &["config", "user.name", "t"]);
        git(&root, &["config", "user.email", "t@t"]);
        git(&root, &["config", "filter.a=b.clean", &trap(dir, "filter")]);
        attribute(&root, "a=b");
        let commit = |message: &str| run(&root,
            &["-c", "user.useConfigOnly=true", "commit", "--no-verify", "--no-gpg-sign", "-m", message]);
        std::fs::write(root.join(FILE), "newer!\n").unwrap();
        touch(&root.join(FILE));
        commit("one").unwrap();
        nothing_started(dir, "commit");
        assert_eq!(run(&root, &["show", "HEAD:note.txt"]).unwrap(), "staged\n");
        let parents = run(&root, &["rev-parse", "HEAD^@"]).unwrap();
        assert_eq!(parents.lines().count(), if merge { 2 } else { 1 });
        assert_eq!(changed(dir), [FILE]);
        assert!(commit("two").is_err(), "an empty commit was made");
        // Any other commit reads the files.
        assert!(run(&root, &["commit", "--no-verify", "-m", "three", "--only", "--", FILE]).is_err());
        nothing_started(dir, "commit --only");
        plain(&root, &["commit", "-qam", "plain"]);
        assert!(started(dir).contains("filter"), "the fixture's filter never runs");
    }
}

/// A linked copy with a staged file, and another file staged and then changed
/// again in the second of the index, without another size.
fn edited_in_one_second(dir: &Path, root: &Path, name: &str) -> PathBuf {
    let copy = dir.join("copies").join(name);
    git(root, &["worktree", "add", "-q", "-b", name, copy.to_str().unwrap()]);
    let second = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let write = |file: &str, text: &str| {
        std::fs::write(copy.join(file), text).unwrap();
        std::fs::File::options().write(true).open(copy.join(file)).unwrap().set_modified(second).unwrap();
    };
    write(FILE, "staged\n");
    write("other.txt", "one\n");
    git(&copy, &["add", "."]);
    write(FILE, "newer!\n");
    let index = root.join(".git/worktrees").join(name).join("index");
    std::fs::File::options().write(true).open(index).unwrap().set_modified(second).unwrap();
    copy
}

#[test]
fn an_edit_in_the_second_of_the_index_shows_after_a_commit_and_an_unstage() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    std::fs::create_dir(dir.join("copies")).unwrap();
    for (key, value) in [("user.name", "t"), ("user.email", "t@t"), ("core.autocrlf", "false"), ("core.trustctime", "false")] {
        git(&root, &["config", key, value]);
    }
    let copies = ["commit", "unstage", "all"].map(|name| (name, edited_in_one_second(dir, &root, name)));
    git(&root, &["config", "filter.t.clean", &trap(dir, "filter")]);
    attribute(&root, "t");
    for (name, copy) in copies {
        let shown = || run(&copy, &["status", "--porcelain"]).unwrap();
        assert!(shown().contains(&format!("AM {FILE}")) || shown().contains(&format!("MM {FILE}")), "{}", shown());
        match name {
            "commit" => {
                run(&copy, &["-c", "user.useConfigOnly=true", "commit", "--no-verify", "--no-gpg-sign", "-m", "x"]).unwrap();
                assert_eq!(shown(), format!(" M {FILE}\n"));
            }
            "unstage" => {
                let body = json!({"action": "unstage", "paths": ["other.txt"], "statusToken": status(&copy).unwrap()["statusToken"]});
                assert!(mutate_changes(&copy, &body).unwrap()["ok"] == true);
                assert_eq!(shown(), format!("MM {FILE}\n?? other.txt\n"));
            }
            _ => {
                run(&copy, &["reset", "--quiet", "HEAD"]).unwrap();
                assert_eq!(shown(), format!(" M {FILE}\n?? other.txt\n"));
            }
        }
        nothing_started(dir, name);
        assert!(!root.join(".git/worktrees").join(name).join("index.lock").exists());
        let body = json!({"worktreePath": copy, "originalBranch": name});
        let answer = remove_worktree_at(&root, &root, &body, Some(&dir.join("copies"))).unwrap();
        assert_eq!(answer["reason"], "would_discard_work", "{name}: {answer}");
        nothing_started(dir, "removal");
    }
}

#[test]
fn an_unstage_starts_no_filter_and_changes_no_file() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    let act = |action: &str, path: &str| {
        let body = json!({"action": action, "paths": [path], "statusToken": status(&root).unwrap()["statusToken"]});
        mutate_changes(&root, &body)
    };
    let shown = || run(&root, &["status", "--porcelain"]).unwrap();
    git(&root, &["config", "core.autocrlf", "false"]);
    git(&root, &["mv", FILE, "moved.txt"]);
    git(&root, &["config", "filter.t.clean", &trap(dir, "filter")]);
    attribute(&root, "t");
    touch(&root.join("moved.txt"));
    assert_eq!(shown(), format!("R  {FILE} -> moved.txt\n"));
    act("unstage", "moved.txt").unwrap();
    assert_eq!(shown(), format!(" D {FILE}\n?? moved.txt\n"));
    assert_eq!(std::fs::read_to_string(root.join("moved.txt")).unwrap(), "first\n");
    // Staging reads the file, so it stays with the person's own Git.
    assert_eq!(act("stage", "moved.txt").err().map(|e| e.code).as_deref(), Some("external_filter_blocked"));
    // Another Git holds the index, or a stopped one left its lock: nothing
    // changes, and the answer names the file.
    git(&root, &["-c", "filter.t.clean=", "add", "moved.txt"]);
    std::fs::write(root.join(".git/index.lock"), "").unwrap();
    git(&root, &["config", "user.name", "t"]);
    git(&root, &["config", "user.email", "t@t"]);
    let head = run(&root, &["rev-parse", "HEAD"]).unwrap();
    let commit = json!({"action": "commit", "message": "x", "statusToken": status(&root).unwrap()["statusToken"]});
    for answer in [act("unstage", "moved.txt"), mutate_changes(&root, &commit)] {
        let error = answer.unwrap_err();
        assert!(error.code == "git_command_failed" && error.message.contains(".git/index.lock': File exists"), "{}", error.message);
    }
    assert_eq!(run(&root, &["rev-parse", "HEAD"]).unwrap(), head);
    assert!(shown().contains("moved.txt") && !shown().contains("??") && root.join(".git/index.lock").exists());
    std::fs::remove_file(root.join(".git/index.lock")).unwrap();
    act("unstage", "moved.txt").unwrap();
    nothing_started(dir, "unstage");

    // Before the first commit the file only leaves the index.
    let new = dir.join("new");
    std::fs::create_dir(&new).unwrap();
    git(&new, &["init", "-q", "-b", "main"]);
    std::fs::write(new.join(FILE), "first\n").unwrap();
    git(&new, &["add", FILE]);
    git(&new, &["config", "filter.t.clean", &trap(dir, "filter")]);
    let body = json!({"action": "unstage", "paths": [FILE], "statusToken": status(&new).unwrap()["statusToken"]});
    mutate_changes(&new, &body).unwrap();
    assert_eq!(run(&new, &["status", "--porcelain"]).unwrap(), format!("?? {FILE}\n"));
    nothing_started(dir, "unstage before the first commit");
}

/// A commit with something in the place of a signature, after `HEAD`.
fn signed(root: &Path) -> String {
    let ask = |args: &[&str]| String::from_utf8(plain(root, args).stdout).unwrap().trim().to_owned();
    let text = format!(
        "tree {}\nparent {}\nauthor t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n",
        ask(&["rev-parse", "HEAD^{tree}"]), ask(&["rev-parse", "HEAD"]));
    let file = root.join(".git/signed");
    std::fs::write(&file, text).unwrap();
    ask(&["hash-object", "-t", "commit", "-w", ".git/signed"])
}

#[test]
fn a_merge_checks_no_signature_with_a_program_of_the_project() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    trap(dir, "gpg");
    let program = dir.join("gpg.sh");
    std::fs::write(&program, format!("#!/bin/sh\nsh \"{}\" gpg\n", dir.join("trap.sh").to_string_lossy().replace('\\', "/"))).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    git(&root, &["config", "gpg.program", &program.to_string_lossy().replace('\\', "/")]);
    git(&root, &["config", "merge.verifySignatures", "true"]);
    git(&root, &["config", "branch.main.mergeOptions", "--verify-signatures"]);
    let id = signed(&root);
    plain(&root, &["merge", "--ff-only", &id]);
    assert!(started(dir).contains("gpg"), "plain Git checks nothing");
    let merged = run(&root, &["merge", "--ff-only", &id]);
    nothing_started(dir, "merge");
    merged.unwrap();
    assert_eq!(run(&root, &["rev-parse", "HEAD"]).unwrap().trim(), id);
}

#[test]
fn a_clean_copy_goes_without_starting_a_filter_and_a_changed_one_stays() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    let copies = dir.join("copies");
    std::fs::create_dir(&copies).unwrap();
    git(&root, &["config", "filter.t.clean", &trap(dir, "filter")]);
    let remove = |name: &str, work: &dyn Fn(&Path)| {
        let copy = copies.join(name);
        git(&root, &["worktree", "add", "-q", "-b", name, copy.to_str().unwrap()]);
        attribute(&root, "t");
        touch(&copy.join(FILE));
        work(&copy);
        started(dir);
        let body = json!({"worktreePath": copy, "originalBranch": "main"});
        let answer = remove_worktree_at(&root, &root, &body, Some(&copies)).unwrap();
        nothing_started(dir, name);
        (answer, copy)
    };
    let (answer, copy) = remove("clean", &|_| {});
    assert!(answer["ok"] == true && !copy.exists(), "{answer}");
    // Git keeps a copy with repositories of its own, so this one stays too.
    let (answer, copy) = remove("modules", &|copy| {
        let own = String::from_utf8(plain(copy, &["rev-parse", "--absolute-git-dir"]).stdout).unwrap();
        std::fs::create_dir(Path::new(own.trim()).join("modules")).unwrap();
    });
    assert!(answer["ok"] == false && copy.exists(), "{answer}");
    let changes: [(&str, &dyn Fn(&Path)); 2] = [
        ("changed", &|copy| std::fs::write(copy.join(FILE), "other\n").unwrap()),
        ("new", &|copy| std::fs::write(copy.join("new"), "new\n").unwrap()),
    ];
    for (name, work) in changes {
        let (answer, copy) = remove(name, work);
        assert_eq!(answer["reason"], "would_discard_work", "{answer}");
        assert!(copy.join(FILE).exists());
        // Git's own check, for the one that stays.
        plain(&root, &["worktree", "remove", copy.to_str().unwrap()]);
        assert!(name == "new" || started(dir).contains("filter"), "plain Git starts none");
        assert!(copy.exists());
    }
}

/// A project whose filter stores its files in another form than on disk.
fn swapped(dir: &Path, root: &Path) {
    let script = dir.join("swap.sh");
    let text = format!("echo filter >> '{}'\ntr a-z n-za-m\n", dir.join("started").to_string_lossy().replace('\\', "/"));
    std::fs::write(&script, text).unwrap();
    let command = format!("sh \"{}\"", script.to_string_lossy().replace('\\', "/"));
    git(root, &["config", "core.autocrlf", "false"]);
    git(root, &["config", "filter.swap.clean", &command]);
    git(root, &["config", "filter.swap.smudge", &command]);
    std::fs::write(root.join(".gitattributes"), "*.key filter=swap\n").unwrap();
    for n in 0..8 {
        std::fs::write(root.join(format!("{n}.key")), format!("secret {n}\n")).unwrap();
    }
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "swapped"]);
}

#[test]
fn a_new_copy_shows_only_real_changes_without_its_filter() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    swapped(dir, &root);
    let copies = dir.join("copies");
    std::fs::create_dir(&copies).unwrap();
    let make = |name: &str| {
        let copy = copies.join(name);
        let body = json!({"branch": name, "createBranch": true});
        let answer = create_owned_worktree(&json!({}), &root, &root, &body, Some(&copy), || Ok(json!({"effective": {}}))).unwrap();
        assert!(answer["ok"] == true, "{answer}");
        assert!(started(dir).contains("filter"), "Git makes the files with the filter");
        assert!(!root.join(".git/worktrees").join(name).join("index.lock").exists());
        copy
    };
    let shown = |copy: &Path| {
        let shown = run(copy, &["status", "--porcelain"]).unwrap();
        nothing_started(dir, "status");
        shown.lines().map(|line| line[3..].to_owned()).collect::<Vec<_>>()
    };
    let remove = |copy: &Path| {
        let body = json!({"worktreePath": copy, "originalBranch": "main"});
        let answer = remove_worktree_at(&root, &root, &body, Some(&copies)).unwrap();
        nothing_started(dir, "removal");
        answer
    };
    let copy = make("clean");
    assert_eq!(shown(&copy), Vec::<String>::new());
    let answer = remove(&copy);
    assert!(answer["ok"] == true && !copy.exists(), "{answer}");

    let copy = make("edited");
    std::fs::write(copy.join("3.key"), "SECRET 3\n").unwrap();
    assert_eq!(shown(&copy), ["3.key"]);
    assert_eq!(remove(&copy)["reason"], "would_discard_work");
    assert!(copy.join("3.key").exists());

    // Written between the checkout and the refresh, in the same second.
    let hook = root.join(".git/hooks/post-checkout");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\necho 'SECRET 5' > 5.key\n").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    assert_eq!(shown(&make("hook")), ["5.key"]);
}

#[test]
fn a_filter_that_fails_or_hangs_leaves_a_usable_copy() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    swapped(dir, &root);
    let copies = dir.join("copies");
    std::fs::create_dir(&copies).unwrap();
    // Files are made with one command and compared with the other.
    git(&root, &["config", "filter.swap.clean", "exit 1 #"]);
    git(&root, &["config", "filter.swap.required", "true"]);
    let copy = copies.join("fails");
    let body = json!({"branch": "fails", "createBranch": true});
    let answer = create_owned_worktree(&json!({}), &root, &root, &body, Some(&copy), || Ok(json!({"effective": {}}))).unwrap();
    assert!(answer["ok"] == true, "{answer}");
    assert_eq!(std::fs::read_to_string(copy.join("7.key")).unwrap(), "secret 7\n");

    let place = root.join(".git/worktrees/fails");
    let before = std::fs::read(place.join("index")).unwrap();
    // It ends by itself, so without the limit this test ends too.
    let slow = format!("echo slow >> '{}'; sleep 30 #", dir.join("started").to_string_lossy().replace('\\', "/"));
    git(&root, &["config", "filter.swap.clean", &slow]);
    touch(&copy.join("7.key"));
    started(dir);
    let mut command = Command::new(trusted_executable().unwrap());
    command.current_dir(&copy);
    let began = std::time::Instant::now();
    assert_eq!(refresh_new_copy(command, &copy, Duration::from_secs(3)), None);
    assert!(began.elapsed() < Duration::from_secs(20), "{:?}", began.elapsed());
    assert!(started(dir).contains("slow"), "Git did not start the filter");
    assert!(std::fs::read(place.join("index")).unwrap() == before && !place.join("index.lock").exists());
    git(&root, &["config", "filter.swap.clean", "cat"]);
    std::fs::write(copy.join("new"), "new\n").unwrap();
    git(&copy, &["add", "new"]);
}

#[test]
fn a_switch_starts_no_filter_of_a_repository_inside() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    let inner = root.join("in");
    repository(&inner);
    git(&root, &["add", "in"]);
    git(&root, &["commit", "-qm", "nested"]);
    git(&root, &["branch", "side"]);
    std::fs::create_dir_all(inner.join(".git/info")).unwrap();
    std::fs::write(inner.join(".git/info/attributes"), "* filter=t\n").unwrap();
    git(&inner, &["config", "filter.t.clean", &trap(dir, "filter")]);
    touch(&inner.join(FILE));
    run(&root, &["switch", "side"]).unwrap();
    nothing_started(dir, "switch");
    assert_eq!(run(&root, &["branch", "--show-current"]).unwrap().trim(), "side");
    plain(&root, &["switch", "main"]);
    assert!(started(dir).contains("filter"), "plain Git starts none either");
}

#[test]
fn settings_that_cannot_be_read_are_not_settings_without_a_filter() {
    let dir = project();
    let root = dir.path().join("work");
    git(&root, &["config", "include.path", "more"]);
    std::fs::write(root.join(".git/more"), "[broken\n").unwrap();
    assert!(executable_filters(&root), "unreadable settings counted as no filter");
}

/// Not a check: the milliseconds of what opening a project reads, then of the
/// Changes panel, in a process of its own. The same on both sides.
#[test]
#[ignore = "timing probe run by hand on a project named by READ_ROOT; prints to READ_OUT, checks nothing"]
fn time_of_opening() {
    let of = |name: &str| std::env::var(name).unwrap();
    let root = PathBuf::from(of("READ_ROOT"));
    let _ = summary::changed_file_count(&root).unwrap();
    let took = |work: &dyn Fn()| {
        let began = Instant::now();
        crate::read_scope::serve("GET", "/api/codevalanche/workspaces/[workspaceId]/git", Arc::new(AtomicBool::new(false)), work);
        began.elapsed().as_secs_f64() * 1000.0
    };
    let count = took(&|| assert!(summary::changed_file_count(&root).unwrap() > 0));
    let changes = took(&|| assert!(status(&root).unwrap()["unstaged"].is_array()));
    std::fs::write(of("READ_OUT"), format!("{count:.2} {changes:.2}")).unwrap();
}

/// Not a check: writes one read to a file, for a comparison outside this crate.
#[test]
#[ignore = "run by hand: writes one git read of READ_ROOT to READ_OUT for an outside comparison, checks nothing"]
fn read_for_comparison() {
    let of = |name: &str| std::env::var(name).unwrap();
    let args: &[&str] = match of("READ_KIND").as_str() {
        "status" => &["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z", "--"],
        "diff" => &["diff", "--find-renames", "--binary", "--"],
        "cached" => &["diff", "--cached", "--find-renames", "--binary", "--"],
        "between" => &["diff", "--find-renames", "--binary", "HEAD~1", "HEAD", "--"],
        "show" => &["show", "--format=%H", "--find-renames", "--binary", "HEAD", "--"],
        _ => &["diff-tree", "--root", "-r", "--no-commit-id", "-p", "--find-renames", "--binary", "HEAD", "--"],
    };
    let answer = execute(Path::new(&of("READ_ROOT")), args, None, false).unwrap();
    std::fs::write(of("READ_OUT"), answer).unwrap();
}

/// One file put back from the index: only when no filter applies to it, and
/// without starting the ones the project names for other files.
#[test]
fn a_file_is_put_back_only_when_it_uses_no_filter() {
    let dir = project();
    let (dir, root) = (dir.path(), dir.path().join("work"));
    git(&root, &["config", "core.autocrlf", "false"]);
    std::fs::write(root.join(".gitattributes"), "*.dat filter=lfs\n").unwrap();
    std::fs::write(root.join("a.dat"), "data\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "files"]);
    let put_back = |name: &str| {
        std::fs::write(root.join(name), "").unwrap();
        let code = run(&root, &["checkout", "--", name]).err().map(|error| error.code);
        nothing_started(dir, name);
        let read = std::fs::read_to_string(root.join(name)).unwrap();
        // The same file into a folder of its own, by the same rules.
        let out = dir.join("out");
        let prefix = format!("--prefix={}/", out.to_str().unwrap().replace('\\', "/"));
        let apart = run(&root, &["checkout-index", &prefix, "--", name]).err().map(|error| error.code);
        nothing_started(dir, name);
        assert_eq!((&apart, std::fs::read_to_string(out.join(name)).unwrap_or_default()), (&code, read.clone()), "{name}");
        let _ = std::fs::remove_dir_all(&out);
        (code, read)
    };
    let blocked = || (Some("external_filter_blocked".to_owned()), String::new());
    let back = || (None, "first\n".to_owned());
    // As when only the person's settings name the filter.
    assert_eq!(put_back("a.dat"), blocked());
    assert_eq!(put_back(FILE), back());
    for key in ["clean", "smudge"] {
        git(&root, &["config", &format!("filter.lfs.{key}"), &trap(dir, "filter")]);
    }
    git(&root, &["config", "filter.lfs.required", "true"]);
    assert_eq!(put_back("a.dat"), blocked());
    assert_eq!(put_back(FILE), back());
    // The folder and the index both have to say so.
    std::fs::write(root.join(".gitattributes"), "").unwrap();
    assert_eq!(put_back("a.dat"), blocked());
    std::fs::write(root.join(".gitattributes"), "* filter=lfs\n").unwrap();
    assert_eq!(put_back(FILE), blocked());
    git(&root, &["checkout", "-q", "--", ".gitattributes"]);
    // A name that `-c` cannot turn off, and one that reads as no filter.
    for name in ["a=b", "unset"] {
        git(&root, &["config", &format!("filter.{name}.smudge"), "cat"]);
        assert!(put_back(FILE).0.is_some(), "{name}");
        git(&root, &["config", "--remove-section", &format!("filter.{name}")]);
    }
    assert_eq!(put_back(FILE), back());
}

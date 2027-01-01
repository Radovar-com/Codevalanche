//! A project's own Git settings can name programs. Commit, pull, switch, fetch
//! and push must not start one because the project says so.
//!
//! Every planted command writes its name to a file. Plain Git runs the same
//! step on an identical project first, so a plant that could never have
//! started fails here instead of passing as "nothing ran".
use codevalanche_projects::{git, ProjectsContext};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

#[path = "support/http_remote.rs"]
mod http_remote;

/// The answer to a push whose destination is inside the project.
const PUSH_INSIDE_PROJECT: &str = "git_remote_refused";

/// Closed on every machine, so no test reaches a network.
const SSH_REMOTE: &str = "ssh://127.0.0.1:1/fixture.git";

const ALL_EVENTS: [&str; 5] = [
    "post-commit",
    "post-checkout",
    "post-merge",
    "pre-push",
    "reference-transaction",
];

struct Project {
    _dir: tempfile::TempDir,
    ctx: ProjectsContext,
    manifest: Value,
    root: PathBuf,
    /// An ordinary folder outside the project, the remote `origin`.
    remote: PathBuf,
    marker: PathBuf,
}

/// A path as Git's settings and its shell read it on every system.
fn slashed(path: &Path) -> String {
    path.to_str().unwrap().replace('\\', "/")
}

/// Plain Git, with none of the settings of this computer or this person.
fn native_output(root: &Path, args: &[&str]) -> Output {
    let null = codevalanche_platform::NULL_DEVICE;
    let mut command = Command::new("git");
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            command.env_remove(name);
        }
    }
    command
        .current_dir(root)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", null)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_SSH_VARIANT", "ssh")
        .output()
        .unwrap()
}

fn native(root: &Path, args: &[&str]) -> String {
    let output = native_output(root, args);
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn name_the_author(root: &Path) {
    native(root, &["config", "user.name", "Fixture"]);
    native(root, &["config", "user.email", "fixture@example.test"]);
}

impl Project {
    /// On `main`, level with `origin/main`, with a second branch `topic`.
    /// `filter` is the driver that `.gitattributes` asks for on `note.dat`.
    fn new(filter: &str) -> Self {
        let parent = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools");
        std::fs::create_dir_all(&parent).unwrap();
        let dir = tempfile::tempdir_in(parent.canonicalize().map(plain_path).unwrap()).unwrap();
        let root = dir.path().join("workspaces/local-dev/cws_fixture");
        std::fs::create_dir_all(root.join(".creator")).unwrap();
        let ctx = ProjectsContext {
            storage_root: dir.path().join("workspaces"),
            profile_dir: dir.path().join("profile"),
            home_dir: dir.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-28T12:00:00.000Z".into(),
            authorization: None,
        };
        let oracle: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/fn1/search-node-oracle.json"
        ))
        .unwrap();
        let mut manifest = oracle["workspace"].clone();
        manifest["id"] = json!("cws_fixture");
        manifest["rootDir"] = json!(root);
        manifest["createdAt"] = json!(ctx.now);
        manifest["updatedAt"] = json!(ctx.now);
        std::fs::write(
            root.join(".creator/workspace.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();

        native(&root, &["init", "--initial-branch=main"]);
        name_the_author(&root);
        native(&root, &["config", "core.autocrlf", "false"]);
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::write(root.join(".git/info/exclude"), "/.creator/\n/inner.git/\n").unwrap();
        std::fs::write(
            root.join(".gitattributes"),
            format!("*.dat filter={filter}\n"),
        )
        .unwrap();
        // What Git LFS stores, so that its filter finds nothing to change.
        let note = format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 4\n",
            "1".repeat(64)
        );
        std::fs::write(root.join("note.dat"), note).unwrap();
        native(&root, &["add", "-A"]);
        native(&root, &["commit", "-m", "first"]);
        native(&root, &["branch", "topic"]);
        let remote = dir.path().join("remote.git");
        native(
            dir.path(),
            &["init", "--bare", "--initial-branch=main", "remote.git"],
        );
        native(&root, &["remote", "add", "origin", &slashed(&remote)]);
        native(&root, &["push", "--set-upstream", "origin", "main"]);
        let marker = dir.path().join("ran.txt");
        Project {
            ctx,
            manifest,
            root,
            remote,
            marker,
            _dir: dir,
        }
    }

    /// Someone else publishes one more commit.
    fn others_publish(&self) {
        let other = self.root.ancestors().nth(3).unwrap().join("other");
        native(
            &self.remote,
            &["clone", &slashed(&self.remote), &slashed(&other)],
        );
        name_the_author(&other);
        std::fs::write(other.join("theirs.dat"), "theirs\n").unwrap();
        native(&other, &["add", "-A"]);
        native(&other, &["commit", "-m", "theirs"]);
        native(&other, &["push", "origin", "main"]);
    }

    fn commit_own(&self) {
        std::fs::write(self.root.join("own.txt"), "own\n").unwrap();
        native(&self.root, &["add", "-A"]);
        native(&self.root, &["commit", "-m", "own"]);
    }

    fn head(&self) -> String {
        native(&self.root, &["rev-parse", "HEAD"])
    }

    fn published(&self) -> String {
        native(&self.remote, &["rev-parse", "refs/heads/main"])
    }

    /// The shell command that leaves `name` in the marker file.
    fn leaves(&self, name: &str) -> String {
        format!("echo {name} >> '{}'", slashed(&self.marker))
    }

    fn ran(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_to_string(&self.marker)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.split_whitespace().next().map(str::to_owned))
            .collect();
        names.sort();
        names.dedup();
        names
    }

    fn ask(&self, step: Step) -> Result<Value, String> {
        git::handle(
            &self.ctx,
            &self.manifest,
            "POST",
            "git",
            &Default::default(),
            &step.body(),
        )
        .map(|answer| answer["result"].clone())
        .map_err(|refusal| refusal.code)
    }
}

/// `canonicalize` without the `\\?\` Git does not read in a remote's address.
fn plain_path(path: PathBuf) -> PathBuf {
    path.to_str()
        .unwrap()
        .strip_prefix(r"\\?\")
        .map(PathBuf::from)
        .unwrap_or(path)
}

#[derive(Clone, Copy, Debug)]
enum Step {
    Commit,
    Pull,
    Switch,
    Fetch,
    Push,
}

impl Step {
    fn body(self) -> Value {
        let mut body = match self {
            Step::Commit => json!({"action":"commit","message":"second"}),
            Step::Pull => json!({"action":"pull"}),
            Step::Switch => json!({"action":"checkout_branch","name":"topic"}),
            Step::Fetch => json!({"action":"fetch"}),
            Step::Push => json!({"action":"push"}),
        };
        body["surface"] = json!("activity_git");
        if matches!(self, Step::Commit | Step::Pull | Step::Push) {
            body["confirmDefaultBranch"] = json!(true);
        }
        body
    }

    /// The same step in plain Git. The app reads the status before each one.
    fn natively(self, root: &Path) {
        native_output(root, &["status", "--porcelain"]);
        match self {
            Step::Commit => {
                native_output(root, &["add", "-A"]);
                native_output(root, &["commit", "--no-verify", "-m", "second"])
            }
            Step::Pull => native_output(root, &["pull", "--ff-only", "--", "origin", "main"]),
            Step::Switch => native_output(root, &["switch", "topic"]),
            Step::Fetch => native_output(root, &["fetch", "origin"]),
            Step::Push => {
                native_output(root, &["push", "origin", "refs/heads/main:refs/heads/main"])
            }
        };
    }

    /// Leaves the step something to do.
    fn prepare(self, project: &Project) {
        match self {
            Step::Commit => std::fs::write(project.root.join("new.txt"), "new\n").unwrap(),
            Step::Pull | Step::Fetch => project.others_publish(),
            Step::Switch => {}
            Step::Push => project.commit_own(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Plant {
    Filter,
    /// `-c filter.a=b.clean=` sets `filter.a`, so this name escapes a reset on
    /// the command line.
    FilterNamedWithEquals,
    Hook,
    Ssh,
    UploadPack,
    ReceivePack,
    AlternateRefs,
}

impl Plant {
    fn filter(self) -> &'static str {
        if matches!(self, Plant::FilterNamedWithEquals) {
            "a=b"
        } else {
            "planted"
        }
    }

    fn put(self, project: &Project) {
        let root = &project.root;
        let set = |key: &str, value: &str| {
            native(root, &["config", key, value]);
        };
        match self {
            Plant::Filter | Plant::FilterNamedWithEquals => {
                set(
                    &format!("filter.{}.clean", self.filter()),
                    &format!("{}; cat", project.leaves("filter")),
                );
                // Same bytes, another time: Git has to read the file again,
                // through the filter, to see that it is unchanged.
                std::fs::File::options()
                    .write(true)
                    .open(root.join("note.dat"))
                    .unwrap()
                    .set_modified(SystemTime::now() - Duration::from_secs(3600))
                    .unwrap();
            }
            Plant::Hook => {
                set("hook.planted.command", &project.leaves("hook"));
                for event in ALL_EVENTS {
                    native(root, &["config", "--add", "hook.planted.event", event]);
                }
            }
            Plant::Ssh => {
                set("remote.origin.url", SSH_REMOTE);
                set(
                    "core.sshCommand",
                    &format!("{}; false", project.leaves("ssh")),
                );
            }
            Plant::UploadPack => {
                set(
                    "remote.origin.uploadpack",
                    &format!("{}; git-upload-pack", project.leaves("uploadpack")),
                );
            }
            Plant::ReceivePack => {
                set(
                    "remote.origin.receivepack",
                    &format!("{}; git-receive-pack", project.leaves("receivepack")),
                );
            }
            Plant::AlternateRefs => {
                let borrowed = root.ancestors().nth(3).unwrap().join("borrowed.git");
                native(
                    root,
                    &["clone", "--bare", &slashed(root), &slashed(&borrowed)],
                );
                let list = root.join(".git/objects/info");
                std::fs::create_dir_all(&list).unwrap();
                std::fs::write(
                    list.join("alternates"),
                    format!("{}\n", slashed(&borrowed.join("objects"))),
                )
                .unwrap();
                set(
                    "core.alternateRefsCommand",
                    &format!("{}; true", project.leaves("alternates")),
                );
            }
        }
    }

    /// Git runs hooks named in the settings since 2.54; an older one ignores
    /// them, so there is nothing to start.
    fn known_to_git(self) -> bool {
        if !matches!(self, Plant::Hook) {
            return true;
        }
        let version = native(Path::new("."), &["--version"]);
        let mut numbers = version
            .trim_start_matches("git version ")
            .split('.')
            .map(|part| part.trim().parse::<u32>().unwrap_or(0));
        (numbers.next().unwrap_or(0), numbers.next().unwrap_or(0)) >= (2, 54)
    }
}

/// No plant of `plants` may start when the app takes `step`.
fn nothing_planted_runs(step: Step, plants: &[Plant]) {
    let mut started = vec![];
    for &plant in plants {
        let build = || {
            let project = Project::new(plant.filter());
            step.prepare(&project);
            plant.put(&project);
            assert_eq!(
                project.ran(),
                [""; 0],
                "{plant:?}: setting up the project started the program"
            );
            project
        };
        if plant.known_to_git() {
            let control = build();
            step.natively(&control.root);
            assert_eq!(
                control.ran().len(),
                1,
                "{plant:?}: plain Git does not start it on {step:?}"
            );
        }
        let project = build();
        let answer = project.ask(step);
        for name in project.ran() {
            started.push(format!("{plant:?} ({name}), answer {answer:?}"));
        }
    }
    assert!(
        started.is_empty(),
        "{step:?}: the planted program ran:\n{}",
        started.join("\n")
    );
}

#[test]
fn commit_starts_no_program_the_project_names() {
    nothing_planted_runs(
        Step::Commit,
        &[Plant::Filter, Plant::FilterNamedWithEquals, Plant::Hook],
    );
}

#[test]
fn switch_starts_no_program_the_project_names() {
    nothing_planted_runs(
        Step::Switch,
        &[Plant::Filter, Plant::FilterNamedWithEquals, Plant::Hook],
    );
}

#[test]
fn pull_starts_no_program_the_project_names() {
    nothing_planted_runs(
        Step::Pull,
        &[
            Plant::Filter,
            Plant::FilterNamedWithEquals,
            Plant::Hook,
            Plant::Ssh,
            Plant::UploadPack,
            Plant::AlternateRefs,
        ],
    );
}

#[test]
fn fetch_starts_no_program_the_project_names() {
    nothing_planted_runs(
        Step::Fetch,
        &[
            Plant::Filter,
            Plant::FilterNamedWithEquals,
            Plant::Hook,
            Plant::Ssh,
            Plant::UploadPack,
            Plant::AlternateRefs,
        ],
    );
}

#[test]
fn push_starts_no_program_the_project_names() {
    nothing_planted_runs(
        Step::Push,
        &[
            Plant::Filter,
            Plant::FilterNamedWithEquals,
            Plant::Hook,
            Plant::Ssh,
            Plant::ReceivePack,
        ],
    );
}

/// `act` with `remote.git` served as plain files on this computer. `reached`
/// runs once, when Git asks for the first file.
fn served(remote: &Path, reached: impl FnOnce() + Send, act: impl FnOnce(&str)) {
    native(remote, &["update-server-info"]);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let mut reached = Some(reached);
            for socket in listener.incoming() {
                if done.load(Ordering::SeqCst) {
                    return;
                }
                let mut socket = socket.unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                let mut request = String::new();
                let mut lines = BufReader::new(socket.try_clone().unwrap());
                if lines.read_line(&mut request).is_err() {
                    continue;
                }
                let mut header = String::new();
                while lines
                    .read_line(&mut header)
                    .is_ok_and(|_| !header.trim().is_empty())
                {
                    header.clear();
                }
                if let Some(reached) = reached.take() {
                    reached();
                }
                let asked = request
                    .split(' ')
                    .nth(1)
                    .unwrap_or("/")
                    .split('?')
                    .next()
                    .unwrap();
                let (status, body) =
                    match std::fs::read(remote.join(asked.trim_start_matches("/remote.git/"))) {
                        Ok(body) => ("200 OK", body),
                        Err(_) => ("404 Not Found", vec![]),
                    };
                let head = format!(
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                    body.len()
                );
                // Git may have closed the connection already.
                let _ = socket
                    .write_all(head.as_bytes())
                    .and_then(|()| socket.write_all(&body));
            }
        });
        // Lets the server end also when `act` panics.
        struct End<'a>(&'a AtomicBool, std::net::SocketAddr);
        impl Drop for End<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
                let _ = TcpStream::connect(self.1);
            }
        }
        let _end = End(&done, address);
        act(&format!("http://{address}/remote.git"));
    });
}

/// Pull asks the remote first and changes the files afterwards. A setting
/// written in between was not there when the app looked.
#[test]
fn a_program_named_after_the_settings_were_read_does_not_run() {
    http_remote::git_reaches_http_remotes();
    let build = || {
        let project = Project::new("planted");
        Step::Pull.prepare(&project);
        project
    };
    let pull = |project: &Project, act: &dyn Fn()| {
        let plant = || {
            let late = format!(
                "\n[filter \"planted\"]\n\tsmudge = \"{}; cat\"\n",
                project.leaves("late")
            );
            let mut config = std::fs::File::options()
                .append(true)
                .open(project.root.join(".git/config"))
                .unwrap();
            config.write_all(late.as_bytes()).unwrap();
        };
        served(&project.remote, plant, |address| {
            native(&project.root, &["config", "remote.origin.url", address]);
            act();
        });
        let config = std::fs::read_to_string(project.root.join(".git/config")).unwrap();
        assert!(config.contains("late"), "the pull never reached the remote");
    };
    let control = build();
    pull(&control, &|| Step::Pull.natively(&control.root));
    assert_eq!(control.ran(), ["late"], "plain Git does not start it");

    let project = build();
    pull(&project, &|| {
        let _ = project.ask(Step::Pull);
    });
    assert_eq!(project.ran(), [""; 0], "the planted program ran");
}

/// A folder that is another spelling of `target`.
fn link(target: &Path, at: &Path) {
    #[cfg(windows)]
    {
        // `mklink` reads `/` as the start of an option.
        let own = |path: &Path| path.to_str().unwrap().replace('/', "\\");
        let made = Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .args([own(at), own(target)])
            .output()
            .unwrap();
        assert!(
            made.status.success(),
            "{}",
            String::from_utf8_lossy(&made.stderr)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, at).unwrap();
}

fn hook_file(repository: &Path, event: &str, command: &str) {
    let file = repository.join("hooks").join(event);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, format!("#!/bin/sh\n{command}\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

/// A push starts the hooks of the repository it reaches, and one inside the
/// project came with the project.
#[test]
fn a_push_to_a_repository_inside_the_project_is_refused() {
    type Address = fn(&Project) -> String;
    let addresses: [(&str, Address); 5] = [
        ("full path", |p| slashed(&p.root.join("inner.git"))),
        ("relative path", |_| "./inner.git".into()),
        ("file address", |p| {
            format!(
                "file:///{}",
                slashed(&p.root.join("inner.git")).trim_start_matches('/')
            )
        }),
        ("through a link outside", |p| {
            let door = p.root.ancestors().nth(3).unwrap().join("door");
            link(&p.root, &door);
            slashed(&door.join("inner.git"))
        }),
        ("other letter case", |p| {
            slashed(&p.root.join("inner.git")).to_uppercase()
        }),
    ];
    // Elsewhere another letter case is another folder.
    let same_folder = if cfg!(windows) { 5 } else { 4 };
    let build = |address: Address| {
        let project = Project::new("planted");
        Step::Push.prepare(&project);
        native(
            &project.root,
            &["init", "--bare", "--initial-branch=main", "inner.git"],
        );
        hook_file(
            &project.root.join("inner.git"),
            "pre-receive",
            &project.leaves("inner"),
        );
        native(
            &project.root,
            &["config", "remote.origin.url", &address(&project)],
        );
        project
    };
    let mut wrong = vec![];
    for (spelling, address) in addresses.into_iter().take(same_folder) {
        let control = build(address);
        Step::Push.natively(&control.root);
        assert_eq!(
            control.ran(),
            ["inner"],
            "{spelling}: plain Git does not start it"
        );

        let project = build(address);
        let answer = project.ask(Step::Push);
        if !project.ran().is_empty() {
            wrong.push(format!("{spelling}: the planted program ran"));
        }
        if !matches!(&answer, Ok(result) if result["code"] == PUSH_INSIDE_PROJECT) {
            wrong.push(format!("{spelling}: answer {answer:?}"));
        }
        if !native(&project.root.join("inner.git"), &["for-each-ref"]).is_empty() {
            wrong.push(format!("{spelling}: the branch was pushed"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Nothing planted: every step still does its work with an ordinary remote
/// folder. The hook files are the person's own; the app has never run them on
/// these steps, and this keeps that as it is.
#[test]
fn every_step_works_with_an_ordinary_remote_and_leaves_hook_files_alone() {
    for step in [
        Step::Commit,
        Step::Pull,
        Step::Switch,
        Step::Fetch,
        Step::Push,
    ] {
        let project = Project::new("planted");
        step.prepare(&project);
        for event in ["pre-commit", "commit-msg"].into_iter().chain(ALL_EVENTS) {
            hook_file(&project.root.join(".git"), event, &project.leaves(event));
        }
        let before = project.head();
        let result = project.ask(step).unwrap();
        assert_eq!(result["ok"], true, "{step:?}: {result}");
        match step {
            Step::Commit => assert_ne!(project.head(), before),
            Step::Pull => assert_eq!(project.head(), project.published()),
            Step::Switch => assert_eq!(result["state"]["currentBranch"], "topic"),
            Step::Fetch => {
                assert_eq!(
                    native(&project.root, &["rev-parse", "origin/main"]),
                    project.published()
                )
            }
            Step::Push => assert_eq!(project.published(), before),
        }
        assert_eq!(project.ran(), [""; 0], "{step:?} ran a hook file");
    }
}

/// Runs `test` again in a process of its own with these variables: the app
/// reads the person's settings from the environment, which all tests share.
fn in_own_process(test: &str, set: &[(&str, &Path)]) {
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture"])
        .envs(set.iter().copied())
        .output()
        .unwrap();
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.status.success() && text.contains("1 passed"),
        "{text}"
    );
}

/// A filter the person installed for all projects, Git LFS included: a project
/// whose files use it is answered as before, any other project works.
#[test]
fn the_persons_own_filter_is_answered_as_before() {
    const OWN: &str = "CV_GIT_PROGRAMS_OWN_FILTER";
    if std::env::var_os(OWN).is_none() {
        let dir = tempfile::tempdir().unwrap();
        let settings = dir.path().join("gitconfig");
        std::fs::write(
            &settings,
            "[filter \"mine\"]\n\tclean = cat\n\tsmudge = cat\n\
             [filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\
             \tprocess = git-lfs filter-process\n\trequired = true\n",
        )
        .unwrap();
        in_own_process(
            "the_persons_own_filter_is_answered_as_before",
            &[(OWN, dir.path()), ("GIT_CONFIG_GLOBAL", &settings)],
        );
        return;
    }
    for step in [Step::Commit, Step::Pull, Step::Switch] {
        for filter in ["mine", "lfs"] {
            let project = Project::new(filter);
            step.prepare(&project);
            let before = project.head();
            let result = project.ask(step).unwrap();
            assert_eq!(
                result["code"], "git_external_filter_blocked",
                "{step:?} with {filter}: {result}"
            );
            assert_eq!(project.head(), before);
        }
        let project = Project::new("nobody-has-it");
        step.prepare(&project);
        let result = project.ask(step).unwrap();
        assert_eq!(result["ok"], true, "{step:?} without the filter: {result}");
    }
}

/// `git lfs version` asks a project alias when Git LFS is not installed, so
/// the answer and the program would be the project's. Windows is left out: the
/// installed Git brings `git-lfs` in its own folder, and it wins.
#[cfg(unix)]
#[test]
fn an_alias_named_lfs_does_not_run() {
    const ONLY_GIT: &str = "CV_GIT_PROGRAMS_ONLY_GIT";
    if std::env::var_os(ONLY_GIT).is_none() {
        let dir = tempfile::tempdir().unwrap();
        let found = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|folder| folder.join("git"))
            .find_map(|file| file.canonicalize().ok())
            .unwrap();
        std::os::unix::fs::symlink(found, dir.path().join("git")).unwrap();
        in_own_process(
            "an_alias_named_lfs_does_not_run",
            &[(ONLY_GIT, dir.path()), ("PATH", dir.path())],
        );
        return;
    }
    let build = || {
        let project = Project::new("planted");
        native(
            &project.root,
            &[
                "config",
                "alias.lfs",
                &format!("!{}", project.leaves("alias")),
            ],
        );
        project
    };
    let control = build();
    native_output(&control.root, &["lfs", "version"]);
    assert_eq!(control.ran(), ["alias"], "plain Git does not start it");

    let project = build();
    let request = json!({
        "action":"worktree-create","branch":"projects/worker","createBranch":true,"startPoint":"HEAD"
    });
    let answer = git::handle_owned_worktree_in(
        &project.ctx,
        &project.manifest,
        &project.root,
        "agent",
        &request,
    );
    assert_eq!(
        project.ran(),
        [""; 0],
        "the planted program ran, answer {answer:?}"
    );
}

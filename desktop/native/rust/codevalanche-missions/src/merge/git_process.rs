//! Running git for a merge: the hook-free and hook-running modes, time limits, pipes, locks and settings.
//! Moved out of `merge.rs` unchanged (28 Nov 2026); a private item is `pub(super)`, the same callers as before.

use super::*;

// ------------------------------------------------------------- running git

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Run {
    /// Can run no hook and no configured program (L7h): the hooks path is an
    /// empty folder of the app, fsmonitor is off, the index is never
    /// refreshed on its own. An object missing from a partial clone comes over
    /// the web or not at all, so no program the project names fetches it, and
    /// no login is asked. What cannot be read is never "nothing found".
    Read,
    /// `Read`, with paths read literally (`*` is a file named `*`).
    Literal,
    /// `Literal`, of what is already on this computer: a partial clone fetches
    /// nothing for it. Said through the environment, because `--no-lazy-fetch`
    /// stops a Git older than 2.44 with "unknown option" (Ubuntu 24.04 has
    /// 2.43). Such a Git may not know `GIT_NO_LAZY_FETCH` either; without a
    /// protocol its fetch cannot start.
    Offline,
    /// Settings read as they are (`git config`, `git var`).
    Plain,
    /// A commit or a merge: the hooks run (never `--no-verify`), within the
    /// hook time limit, their processes stopped at the limit.
    Hooks,
}

/// An empty folder only the app made, for `core.hooksPath` in `Run::Read`.
pub(super) fn no_hooks_dir() -> String {
    static DIR: OnceLock<Mutex<PathBuf>> = OnceLock::new();
    let cell = DIR.get_or_init(|| Mutex::new(PathBuf::new()));
    let mut dir = cell.lock().unwrap_or_else(|p| p.into_inner());
    let empty = |d: &Path| d.is_dir() && std::fs::read_dir(d).is_ok_and(|mut e| e.next().is_none());
    // A new folder each time it is not empty, made by the app itself
    // (`create_dir` fails on a folder someone else made first, RV2 C10).
    let mut tries = 0u32;
    while !empty(&dir) && tries < 16 {
        tries += 1;
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let fresh = std::env::temp_dir().join(format!("codevalanche-no-hooks-{}-{}", std::process::id(), hex(&format!("{nanos}:{tries}"), 24)));
        if std::fs::create_dir(&fresh).is_ok() {
            *dir = fresh;
        }
    }
    dir.display().to_string()
}

/// How long a hook may run, per repository (tests shorten it).
pub(super) fn hook_timeouts() -> &'static Mutex<HashMap<PathBuf, Duration>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, Duration>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

#[cfg(test)]
pub(crate) fn set_hook_timeout_for_tests(repo: &Path, limit: Duration) {
    let key = common_dir(repo).unwrap_or_else(|| repo.to_path_buf());
    hook_timeouts().lock().unwrap().insert(key, limit);
}

pub(super) fn hook_timeout(dir: &Path) -> Duration {
    let key = common_dir(dir);
    key.and_then(|k| hook_timeouts().lock().unwrap_or_else(|p| p.into_inner()).get(&k).copied()).unwrap_or(HOOK_TIMEOUT)
}

/// Every git command of this module, with its folder (n10_s1_17, n10_s1_23).
#[cfg(test)]
pub(crate) fn git_log() -> &'static Mutex<Vec<(PathBuf, Vec<String>)>> {
    static LOG: OnceLock<Mutex<Vec<(PathBuf, Vec<String>)>>> = OnceLock::new();
    LOG.get_or_init(Default::default)
}

pub(super) const TIMED_OUT: i32 = -2;

#[cfg(test)]
thread_local! {
    /// Tests only: the git "global" settings file for this thread's git
    /// commands, so a test can change them without touching other tests.
    pub(crate) static TEST_GIT_GLOBAL: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

pub(super) fn git_run(dir: &Path, args: &[&str], input: Option<Vec<u8>>, run: Run) -> Result<Vec<u8>, (i32, String)> {
    use std::io::{Read, Write};
    let mut full: Vec<String> = Vec::new();
    match run {
        Run::Read | Run::Literal | Run::Offline => {
            full.extend(["--no-optional-locks", "-c", "core.fsmonitor=false", "-c"].map(str::to_owned));
            full.push(format!("core.hooksPath={}", no_hooks_dir()));
        }
        Run::Plain => full.push("--no-optional-locks".into()),
        Run::Hooks => full.extend(["-c", "core.fsmonitor=false"].map(str::to_owned)),
    }
    if matches!(run, Run::Read | Run::Literal) {
        full.extend(["-c", "credential.helper=", "-c", "core.askPass=false"].map(str::to_owned));
    }
    full.extend(args.iter().map(|a| (*a).to_owned()));
    #[cfg(test)]
    git_log().lock().unwrap_or_else(|p| p.into_inner()).push((dir.to_path_buf(), full.clone()));
    let mut command = Command::new("git");
    command.current_dir(dir).args(&full).env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "Never").env("GIT_EDITOR", "true");
    if matches!(run, Run::Read | Run::Literal) {
        command.env("GIT_ALLOW_PROTOCOL", "http:https").env("GIT_ASKPASS", "false");
    }
    if matches!(run, Run::Literal | Run::Offline) {
        command.env("GIT_LITERAL_PATHSPECS", "1");
    }
    if run == Run::Offline {
        command.env("GIT_NO_LAZY_FETCH", "1").env("GIT_ALLOW_PROTOCOL", "none");
    }
    #[cfg(test)]
    TEST_GIT_GLOBAL.with(|g| if let Some(g) = g.borrow().as_ref() { command.env("GIT_CONFIG_GLOBAL", g); });
    #[cfg(unix)]
    if run == Run::Hooks {
        use std::os::unix::process::CommandExt;
        command.process_group(0); // the hook's processes are stopped with it
    }
    command.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    let launched = codevalanche_process_supervisor::windows_process::spawn_hidden(&mut command);
    #[cfg(not(windows))]
    let launched = command.spawn();
    let mut child = launched.map_err(|error| (-1, error.to_string()))?;
    let writer = input.and_then(|bytes| child.stdin.take().map(|mut stdin| std::thread::spawn(move || { let _ = stdin.write_all(&bytes); })));
    // n10 S1 p2 (Sol S1-P2-A01): each reader keeps what it read in a shared
    // buffer and says when its pipe closed. A hook's background process can
    // hold the pipe after git exits; then git_run takes what was read and
    // returns, and the reader goes on draining (that process is not stopped).
    let stdout = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let stderr = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let limit = (run == Run::Hooks).then(|| hook_timeout(dir));
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if limit.is_some_and(|l| started.elapsed() >= l) => {
                stop_tree(&mut child);
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(15)),
            Err(error) => return Err((-1, error.to_string())),
        }
    };
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    // After a stop, a process that left the group could keep the pipes open:
    // never wait for it. After git exits, a hook's command waits at most
    // DRAIN_GRACE (within what is left of its limit) for the pipes to close;
    // the result comes from git's exit code, the output only words its error.
    let (out, err) = match (status.is_some(), limit) {
        (false, _) => (Vec::new(), Vec::new()),
        (true, None) => (stdout.wait(None), stderr.wait(None)),
        (true, Some(limit)) => {
            let until = Instant::now() + DRAIN_GRACE.min(limit.saturating_sub(started.elapsed()));
            (stdout.wait(Some(until)), stderr.wait(Some(until)))
        }
    };
    match status {
        None => Err((TIMED_OUT, format!("stopped after {} s: {}", limit.unwrap_or_default().as_secs(), String::from_utf8_lossy(&err).trim()))),
        Some(status) if status.success() => Ok(out),
        Some(status) => Err((status.code().unwrap_or(-1), format!("{}{}", String::from_utf8_lossy(&out), String::from_utf8_lossy(&err)).trim().to_owned())),
    }
}

/// How long a hook's command waits after git exits for its output pipes to
/// close (a background process the hook started may hold them).
pub(super) const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// n10 S1 p2 (Sol S1-P2-A01): each reader keeps what it read in a shared
/// buffer and says when its pipe closed. A hook's background process can
/// hold the pipe after git exits; then git_run takes what was read and
/// returns, and the reader goes on draining (that process is not stopped).
/// The reader holds the buffer weakly: once the output was taken (or the
/// command was stopped), it drops what it reads instead of keeping it (N1).
pub(crate) fn drain(pipe: Option<Box<dyn std::io::Read + Send>>) -> Drain {
    let (read, done) = (Arc::new(Mutex::new(Vec::new())), mpsc::channel::<()>());
    let (into, closed) = (Arc::downgrade(&read), done.0);
    std::thread::spawn(move || {
        if let Some(mut pipe) = pipe {
            let mut chunk = [0u8; 8192];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Some(read) = into.upgrade() {
                            read.lock().unwrap_or_else(|p| p.into_inner()).extend_from_slice(&chunk[..n]);
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
        }
        let _ = closed.send(());
    });
    Drain { read, closed: done.1 }
}

/// One output pipe of a git command, read on its own thread.
pub(crate) struct Drain {
    read: Arc<Mutex<Vec<u8>>>,
    closed: mpsc::Receiver<()>,
}

impl Drain {
    /// The buffer the reader fills, for a test to watch after `wait`.
    #[cfg(test)]
    pub(crate) fn buffer(&self) -> std::sync::Weak<Mutex<Vec<u8>>> {
        Arc::downgrade(&self.read)
    }
    /// What was read once the pipe closed, or by `until` at the latest.
    pub(crate) fn wait(self, until: Option<Instant>) -> Vec<u8> {
        let _ = match until {
            None => self.closed.recv().map_err(|_| ()),
            Some(until) => self.closed.recv_timeout(until.saturating_duration_since(Instant::now())).map_err(|_| ()),
        };
        // Taken, not copied: dropping `self` frees the buffer for good.
        std::mem::take(&mut *self.read.lock().unwrap_or_else(|p| p.into_inner()))
    }
}

/// Stops a hook command and every process it started.
pub(crate) fn stop_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    codevalanche_process_supervisor::windows_process::terminate_owned_tree(child);
    #[cfg(unix)]
    {
        let pid = child.id();
        let _ = Command::new("kill").args(["-KILL", "--", &format!("-{pid}")]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(not(windows))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// n10-NATIV B1-A1-revert (Maintainer, 15 Nov 2026): what the agent's checkout
/// holds now, as one hash: its commit, its index, and the raw bytes of every
/// file git does not ignore (tracked, edited or new). Read only: no git
/// command here refreshes the index or runs a filter or a hook (RV2 A1), and
/// files are read as they are. A file over 8 MB counts by its size and time.
/// `None` when the folder is no git checkout.
pub(crate) fn work_fingerprint(worktree: &Path) -> Option<String> {
    const WHOLE: u64 = 8 * 1024 * 1024;
    let head = read(worktree, &["rev-parse", "--verify", "-q", "HEAD"]).ok()?;
    let index = git_run(worktree, &["ls-files", "-s", "-z"], None, Run::Read).ok()?;
    let files = git_run(worktree, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"], None, Run::Read).ok()?;
    let paths: BTreeSet<&[u8]> = files.split(|b| *b == 0).filter(|p| !p.is_empty()).collect();
    let mut all = Sha256::new();
    all.update(head.as_bytes());
    all.update(b"\0");
    all.update(Sha256::digest(&index));
    for path in paths {
        all.update(b"\0");
        all.update(path);
        all.update(b"\0");
        let file = worktree.join(String::from_utf8_lossy(path).as_ref());
        match std::fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_file() && meta.len() <= WHOLE => match std::fs::File::open(&file) {
                Ok(mut f) => {
                    let mut one = Sha256::new();
                    if std::io::copy(&mut f, &mut one).is_err() {
                        return None;
                    }
                    all.update(one.finalize());
                }
                Err(_) => return None,
            },
            Ok(meta) => {
                let at = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
                all.update(format!("{}:{}:{at}", if meta.is_file() { "big" } else { "other" }, meta.len()).as_bytes());
            }
            Err(_) => all.update(b"-"),
        }
    }
    Some(all.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

pub(super) fn git(dir: &Path, args: &[&str], run: Run) -> Result<String, (i32, String)> {
    let out = String::from_utf8_lossy(&git_run(dir, args, None, run)?).into_owned();
    // In a list of names a space belongs to the name.
    Ok(if args.contains(&"-z") { out } else { out.trim().to_owned() })
}

pub(super) fn read(dir: &Path, args: &[&str]) -> Result<String, (i32, String)> {
    git(dir, args, Run::Read)
}

/// Read committed test sources without executing filters, hooks or external diff drivers.
pub(crate) fn check_blobs(dir: &Path, input: Vec<u8>, sizes_only: bool) -> Option<Vec<u8>> {
    let mode = if sizes_only { "--batch-check" } else { "--batch" };
    git_run(dir, &["--no-replace-objects", "cat-file", mode], Some(input), Run::Offline).ok()
}

/// Paths given to git on stdin, NUL-separated, read literally.
pub(super) fn with_paths(dir: &Path, args: &[&str], paths: &[String]) -> Result<(), (i32, String)> {
    let mut list = Vec::new();
    for path in paths {
        list.extend_from_slice(path.as_bytes());
        list.push(0);
    }
    let mut full = args.to_vec();
    full.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    git_run(dir, &full, Some(list), Run::Literal).map(|_| ())
}

pub(super) fn rev(dir: &Path, spec: &str) -> Option<String> {
    read(dir, &["rev-parse", "--verify", "-q", spec]).ok().filter(|s| !s.is_empty())
}

pub(super) fn current_branch(dir: &Path) -> Option<String> {
    read(dir, &["symbolic-ref", "--short", "-q", "HEAD"]).ok().filter(|s| !s.is_empty())
}

pub(super) fn is_ancestor(dir: &Path, a: &str, b: &str) -> bool {
    read(dir, &["merge-base", "--is-ancestor", a, b]).is_ok()
}

pub(super) fn common_dir(dir: &Path) -> Option<PathBuf> {
    let common = git(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"], Run::Plain).ok()?;
    let common = PathBuf::from(common);
    Some(common.canonicalize().unwrap_or(common))
}

/// The project folder of a worktree: the folder that holds the shared `.git`.
pub(super) fn main_folder(worktree: &Path) -> Option<PathBuf> {
    let common = PathBuf::from(git(worktree, &["rev-parse", "--path-format=absolute", "--git-common-dir"], Run::Plain).ok()?);
    (common.file_name()? == ".git").then(|| common.parent().map(Path::to_path_buf)).flatten()
}

pub(super) fn same_folder(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

pub(crate) enum RepoScope<'a> {
    Checkout(&'a Path),
    Batch(&'a str),
}

impl<'a> From<&'a Path> for RepoScope<'a> {
    fn from(dir: &'a Path) -> Self {
        Self::Checkout(dir)
    }
}

impl<'a> From<&'a PathBuf> for RepoScope<'a> {
    fn from(dir: &'a PathBuf) -> Self {
        Self::Checkout(dir)
    }
}

/// All git work on one repository goes one at a time (K5.9). Reviews
/// outlive individual git operations and can take the checkout lock.
/// Keep lookups independent and never scan repositories to prune batches.
pub(crate) fn repo_lock<'a>(scope: impl Into<RepoScope<'a>>) -> Arc<Mutex<()>> {
    #[derive(Default)]
    struct MergeLocks {
        repositories: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
        batches: Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>,
    }
    static LOCKS: OnceLock<MergeLocks> = OnceLock::new();
    let registry = LOCKS.get_or_init(Default::default);
    match scope.into() {
        RepoScope::Checkout(dir) => {
            let key = common_dir(dir).unwrap_or_else(|| dir.to_path_buf());
            let mut locks = registry.repositories.lock().unwrap_or_else(|p| p.into_inner());
            locks.entry(key).or_default().clone()
        }
        RepoScope::Batch(id) => {
            let mut locks = registry.batches.lock().unwrap_or_else(|e| e.into_inner());
            locks.retain(|_, v| v.strong_count() > 0);
            let entry = locks.entry(id.to_owned()).or_default();
            if let Some(lock) = entry.upgrade() {
                return lock;
            }
            let lock = Arc::default();
            *entry = Arc::downgrade(&lock);
            lock
        }
    }
}

/// Git's own identity (`user.name` and `user.email`): never invented.
pub(super) fn has_identity(dir: &Path) -> bool {
    git(dir, &["var", "GIT_COMMITTER_IDENT"], Run::Plain).is_ok() && git(dir, &["var", "GIT_AUTHOR_IDENT"], Run::Plain).is_ok()
        && git(dir, &["config", "user.email"], Run::Plain).is_ok_and(|email| !email.is_empty())
}

/// `git config -z <scope> --list` as `(key, value)`, keys in lower case.
/// No file for `--global` or `--system` is no settings; any other git error
/// is an error, never "no settings" (RV2 C15, H6).
pub(super) fn config_list(dir: &Path, scope: &[&str]) -> Result<Vec<(String, String)>, String> {
    let mut args = vec!["config", "-z"];
    args.extend(scope);
    args.push("--list");
    let raw = match git_run(dir, &args, None, Run::Plain) {
        Ok(raw) => raw,
        Err(_) if matches!(scope, ["--global"] | ["--system"]) => Vec::new(),
        Err((_, message)) => return Err(message),
    };
    Ok(raw.split(|b| *b == 0).filter(|e| !e.is_empty()).map(|entry| {
        let entry = String::from_utf8_lossy(entry);
        let (key, value) = entry.split_once('\n').unwrap_or((&entry, ""));
        (key.to_ascii_lowercase(), value.to_owned())
    }).collect())
}

/// The settings that start a program, as git reads them in `dir` now (every
/// scope, `include` entries followed).
pub(super) fn exec_snapshot(dir: &Path) -> Result<BTreeMap<String, Vec<String>>, String> {
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (key, value) in config_list(dir, &[])? {
        if exec_key(&key) {
            map.entry(key).or_default().push(value);
        }
    }
    Ok(map)
}

/// The folder git runs hooks from for a command in `dir`: `core.hooksPath`
/// resolved as git resolves it, else the repository's `hooks` (RV2 C2). An
/// error is an error, never "none" (H6).
pub(super) fn hooks_dir(dir: &Path) -> Result<PathBuf, String> {
    match git(dir, &["rev-parse", "--path-format=absolute", "--git-path", "hooks"], Run::Plain) {
        Ok(path) if !path.is_empty() => Ok(PathBuf::from(path)),
        Ok(_) => Err("git named no hooks folder.".into()),
        Err((_, message)) => Err(message),
    }
}

/// The key `hook_files` adds when it could not read the whole folder (more
/// than `HOOK_FILES_MAX` files, or deeper than 4 levels): such a folder is
/// never "unchanged" (RV2 R4).
pub(super) const HOOK_FILES_OVERFLOW: &str = "\u{0}overflow";

/// Every file under a hooks folder, tracked, ignored or neither, with a hash
/// of its content (`-` when it cannot be read).
pub(super) fn hook_files(dir: &Path) -> BTreeMap<String, String> {
    fn walk(root: &Path, dir: &Path, depth: u8, out: &mut BTreeMap<String, String>) {
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            // A folder that exists but cannot be read is never "unchanged" (H6).
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                out.insert(HOOK_FILES_OVERFLOW.into(), String::new());
                return;
            }
            Err(_) => return,
        };
        for entry in entries.flatten() {
            if out.len() >= HOOK_FILES_MAX {
                out.insert(HOOK_FILES_OVERFLOW.into(), String::new());
                return;
            }
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if meta.is_dir() {
                if depth < 3 { walk(root, &path, depth + 1, out) } else { out.insert(HOOK_FILES_OVERFLOW.into(), String::new()); }
                continue;
            }
            let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            // A link is read through: git runs what it points to.
            let hash = std::fs::read(&path).map(|b| format!("{:x}", Sha256::digest(&b))).unwrap_or_else(|_| "-".into());
            out.insert(rel, hash);
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, 0, &mut out);
    out
}

#[test]
fn merge_lock_domains_are_independent_and_batches_expire() {
    use super::team::batch_lock;
    let project = tempfile::tempdir().unwrap();
    let id = project.path().to_str().unwrap();
    let repo = repo_lock(project.path());
    let held = repo.lock().unwrap();
    let batch = batch_lock(id);
    let review = batch.try_lock().unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let same = batch_lock(id);
            assert!(Arc::ptr_eq(&batch, &same));
            assert!(matches!(same.try_lock(), Err(std::sync::TryLockError::WouldBlock)));
            assert!(batch_lock("independent-review").try_lock().is_ok());
        });
    });
    let expired = Arc::downgrade(&batch);
    drop(review);
    drop(batch);
    assert!(expired.upgrade().is_none());
    assert!(batch_lock(id).try_lock().is_ok());
    drop(held);
    let retained = Arc::downgrade(&repo);
    drop(repo);
    assert!(Arc::ptr_eq(&retained.upgrade().unwrap(), &repo_lock(&project.path().to_path_buf())));
}

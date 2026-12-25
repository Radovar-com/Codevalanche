//! n10 H3.2: the git reads of a poll, off the poll's thread. Each project
//! (folder) is read on its own thread, so a slow one never holds the others;
//! each git command is stopped after [`POLL_GIT_TIMEOUT`]; a result that
//! arrives after a newer read of the same folder started is ignored.
//!
//! Generic over what a read returns, so the poll's owner decides what it
//! reads ([`status`] is the Missions watch's read) and tests drive it with a
//! fake. At most [`IN_FLIGHT_MAX`] reads of one folder run at once: a folder
//! whose git hangs gets one newer read, not one per poll.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long one git command of a poll may run.
pub const POLL_GIT_TIMEOUT: Duration = Duration::from_secs(10);
/// Reads of one folder running at once (the one that may hang, and a newer one).
pub const IN_FLIGHT_MAX: usize = 2;

/// A finished read: `generation` orders the reads of one folder.
#[derive(Debug, Clone)]
pub struct Reading<T> {
    pub generation: u64,
    pub started: Instant,
    pub value: T,
}

struct Folder<T> {
    next: u64,
    in_flight: Vec<u64>,
    /// A read was asked while `IN_FLIGHT_MAX` ran; one starts when one ends.
    wanted: bool,
    latest: Option<Reading<T>>,
    started_reads: u64,
}

impl<T> Default for Folder<T> {
    fn default() -> Self {
        Self { next: 0, in_flight: Vec::new(), wanted: false, latest: None, started_reads: 0 }
    }
}

type Read<T> = dyn Fn(&Path) -> T + Send + Sync;

struct Inner<T> {
    read: Box<Read<T>>,
    folders: Mutex<HashMap<PathBuf, Folder<T>>>,
    changed: Condvar,
}

/// The poll's reads, by folder. Cloning shares them.
pub struct GitPoll<T>(Arc<Inner<T>>);

impl<T> Clone for GitPoll<T> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<T: Clone + Send + 'static> GitPoll<T> {
    pub fn new(read: impl Fn(&Path) -> T + Send + Sync + 'static) -> Self {
        Self(Arc::new(Inner { read: Box::new(read), folders: Mutex::default(), changed: Condvar::new() }))
    }

    fn folders(&self) -> MutexGuard<'_, HashMap<PathBuf, Folder<T>>> {
        self.0.folders.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Asks for a new read of `root`; returns its generation. A result of
    /// this generation or newer answers the ask (when `IN_FLIGHT_MAX` reads
    /// already run, the read starts when one of them ends, newer).
    pub fn request(&self, root: &Path) -> u64 {
        let mut folders = self.folders();
        let folder = folders.entry(root.to_path_buf()).or_default();
        folder.next += 1;
        let generation = folder.next;
        if folder.in_flight.len() < IN_FLIGHT_MAX {
            self.start(root, folder, generation);
        } else {
            folder.wanted = true;
        }
        generation
    }

    fn start(&self, root: &Path, folder: &mut Folder<T>, generation: u64) {
        folder.in_flight.push(generation);
        folder.started_reads += 1;
        let (poll, root) = (self.clone(), root.to_path_buf());
        let started = Instant::now();
        let spawned = std::thread::Builder::new().name("git-poll".into()).spawn(move || {
            let value = (poll.0.read)(&root);
            poll.deliver(&root, Reading { generation, started, value });
        });
        if spawned.is_err() {
            folder.in_flight.retain(|g| *g != generation);
        }
    }

    /// A read ended. Kept only when no newer read started (or ended) before it.
    fn deliver(&self, root: &Path, reading: Reading<T>) {
        let mut folders = self.folders();
        let folder = folders.entry(root.to_path_buf()).or_default();
        folder.in_flight.retain(|g| *g != reading.generation);
        let newer_started = folder.in_flight.iter().any(|g| *g > reading.generation)
            || folder.latest.as_ref().is_some_and(|l| l.generation > reading.generation);
        if !newer_started {
            folder.latest = Some(reading);
        }
        if folder.wanted && folder.in_flight.len() < IN_FLIGHT_MAX {
            folder.wanted = false;
            folder.next += 1;
            let generation = folder.next;
            self.start(root, folder, generation);
        }
        drop(folders);
        self.0.changed.notify_all();
    }

    /// The newest kept result for `root`, however old.
    pub fn latest(&self, root: &Path) -> Option<Reading<T>> {
        self.folders().get(root).and_then(|f| f.latest.clone())
    }

    /// How many reads of `root` started so far.
    pub fn reads_started(&self, root: &Path) -> u64 {
        self.folders().get(root).map_or(0, |f| f.started_reads)
    }

    /// One poll over `roots`: a new read of each, then up to `budget` in all
    /// for their results. Each root answers with a result asked by this poll,
    /// or `None` when its read is still running (a slow folder costs the
    /// others nothing past `budget`).
    pub fn read_all(&self, roots: &[PathBuf], budget: Duration) -> Vec<(PathBuf, Option<Reading<T>>)> {
        let asked: Vec<(PathBuf, u64)> = roots.iter().map(|root| (root.clone(), self.request(root))).collect();
        let deadline = Instant::now() + budget;
        let mut folders = self.folders();
        loop {
            let answered = |folders: &HashMap<PathBuf, Folder<T>>, root: &PathBuf, generation: u64| {
                folders.get(root).and_then(|f| f.latest.clone()).filter(|l| l.generation >= generation)
            };
            let now = Instant::now();
            if now >= deadline || asked.iter().all(|(root, g)| answered(&folders, root, *g).is_some()) {
                return asked.iter().map(|(root, g)| (root.clone(), answered(&folders, root, *g))).collect();
            }
            folders = self.0.changed.wait_timeout(folders, deadline - now).unwrap_or_else(|p| p.into_inner()).0;
        }
    }

    /// A result for `root` no older than `max_age`: the kept one when it is,
    /// else a new read waited for up to `budget`, else the kept one however
    /// old (`None` when there never was one). Only a folder with no read
    /// running is waited for: one still reading (a slow git) gets a newer
    /// read asked and answers at once with what it has, so it costs the
    /// caller at most one `budget` per slow spell.
    pub fn fresh(&self, root: &Path, max_age: Duration, budget: Duration) -> Option<Reading<T>> {
        if let Some(latest) = self.latest(root).filter(|l| l.started.elapsed() <= max_age) {
            return Some(latest);
        }
        let reading = self.folders().get(root).is_some_and(|f| !f.in_flight.is_empty());
        if reading {
            if self.folders().get(root).is_some_and(|f| f.in_flight.len() < IN_FLIGHT_MAX) {
                self.request(root);
            }
            return self.latest(root);
        }
        let generation = self.request(root);
        let deadline = Instant::now() + budget;
        let mut folders = self.folders();
        loop {
            let latest = folders.get(root).and_then(|f| f.latest.clone());
            let now = Instant::now();
            if latest.as_ref().is_some_and(|l| l.generation >= generation) || now >= deadline {
                return latest;
            }
            folders = self.0.changed.wait_timeout(folders, deadline - now).unwrap_or_else(|p| p.into_inner()).0;
        }
    }
}

/// What the Missions watch reads of a project folder in one go: the
/// folder's place in its repository, `git status`, and the files committed
/// since `committed_after_ms` with their newest commit time.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GitState {
    /// The folder relative to the repository's top (`rev-parse --show-prefix`).
    pub prefix: String,
    /// `status --porcelain=v1 -z --untracked-files=all`, as git wrote it.
    pub porcelain: String,
    /// The window the commit times cover: files committed at or after it.
    pub committed_after_ms: i64,
    /// Repository-relative path → newest commit time in the window (ms).
    pub committed: HashMap<String, i64>,
}

impl GitState {
    /// Whether `path` (relative to the folder) was committed at or after
    /// `since_ms`; `None` when the window does not reach back that far and
    /// the file was not committed within it (unknown).
    pub fn committed_since(&self, path: &str, since_ms: i64) -> Option<bool> {
        let key = format!("{}{}", self.prefix, path.trim_start_matches("./"));
        match self.committed.get(&key) {
            Some(at) if *at >= since_ms => Some(true),
            Some(_) => Some(false),
            None if since_ms >= self.committed_after_ms => Some(false),
            None => None,
        }
    }
}

/// How far back [`status`] reads commit times. The watch looks two hours
/// back (`codevalanche_missions::watch::WINDOW_MS`); a day covers agents
/// whose last change is older.
pub const COMMITS_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);

/// The Missions watch's read of `root`, each command within
/// [`POLL_GIT_TIMEOUT`]. An error (not a repository, a timeout, git
/// missing) is a code; the watch then treats every changed file as
/// uncommitted, as before.
pub fn status(root: &Path) -> Result<GitState, String> {
    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    status_at(root, now_ms)
}

fn status_at(root: &Path, now_ms: i64) -> Result<GitState, String> {
    let git = |args: &[&str]| codevalanche_projects::git::run_with_timeout(root, args, POLL_GIT_TIMEOUT).map_err(|e| e.code);
    let prefix = git(&["rev-parse", "--show-prefix"])?.trim().to_owned();
    let porcelain = git(&["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
    let committed_after_ms = now_ms - COMMITS_WINDOW.as_millis() as i64;
    let since = format!("--since=@{}", committed_after_ms.div_euclid(1000));
    // Records: \x01<unix seconds>, then the record's paths, NUL-separated.
    let log = git(&["log", &since, "-z", "--name-only", "--format=%x01%ct"]).or_else(|code| {
        // A repository with no commit yet has no log.
        if code == "git_command_failed" { Ok(String::new()) } else { Err(code) }
    })?;
    Ok(GitState { prefix, porcelain, committed_after_ms, committed: commit_times(&log) })
}

/// Parses `git log -z --name-only --format=%x01%ct`: newest first, so the
/// first time seen for a path is its newest.
fn commit_times(log: &str) -> HashMap<String, i64> {
    let mut times = HashMap::new();
    let mut current: Option<i64> = None;
    for field in log.split('\0') {
        let field = field.trim_start_matches('\n');
        if let Some(rest) = field.strip_prefix('\u{1}') {
            let (seconds, first_path) = rest.split_once('\n').unwrap_or((rest, ""));
            current = seconds.trim().parse::<i64>().ok().map(|s| s.saturating_mul(1000));
            if let (Some(at), false) = (current, first_path.is_empty()) {
                times.entry(first_path.to_owned()).or_insert(at);
            }
            continue;
        }
        if let (Some(at), false) = (current, field.is_empty()) {
            times.entry(field.to_owned()).or_insert(at);
        }
    }
    times
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(root: &Path, args: &[&str]) {
        codevalanche_projects::git::run(root, args).unwrap();
    }

    #[test]
    fn the_watch_read_names_dirty_files_and_commit_times_of_the_window() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        git(root, &["config", "user.email", "t@example.com"]);
        git(root, &["config", "user.name", "T"]);
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/pay.rs"), "fn pay() {}").unwrap();
        std::fs::write(root.join("cart rs.txt"), "cart").unwrap();
        std::fs::write(root.join("dirty.rs"), "x").unwrap();
        // Before any commit: no log, but a state.
        let empty = status(root).unwrap();
        assert!(empty.committed.is_empty() && empty.porcelain.contains("dirty.rs"));
        git(root, &["add", "src/pay.rs", "cart rs.txt"]);
        git(root, &["-c", "commit.gpgsign=false", "commit", "-q", "-m", "pay"]);
        let state = status(root).unwrap();
        assert_eq!(state.prefix, "");
        assert!(state.porcelain.contains("dirty.rs") && !state.porcelain.contains("pay.rs"), "{state:?}");
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        assert_eq!(state.committed_since("src/pay.rs", now - 60_000), Some(true));
        assert_eq!(state.committed_since("cart rs.txt", now - 60_000), Some(true));
        assert_eq!(state.committed_since("src/pay.rs", now + 60_000), Some(false));
        assert_eq!(state.committed_since("dirty.rs", now - 60_000), Some(false), "never committed, inside the window");
        assert_eq!(state.committed_since("dirty.rs", now - 2 * COMMITS_WINDOW.as_millis() as i64), None, "older than the window");
        // A folder inside the repository sees its own relative names.
        let inner = status(&root.join("src")).unwrap();
        assert_eq!(inner.prefix, "src/");
        assert_eq!(inner.committed_since("pay.rs", now - 60_000), Some(true));
        assert!(status(&tempfile::tempdir().unwrap().path().join("none")).is_err());
    }

    #[test]
    fn the_watch_read_starts_no_filter_of_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        std::fs::create_dir(&root).unwrap();
        git(&root, &["init", "-q"]);
        std::fs::write(root.join("a.txt"), "same\n").unwrap();
        git(&root, &["-c", "core.autocrlf=false", "add", "a.txt"]);
        let marker = dir.path().join("started");
        let command = format!("echo x >> \"{}\"; cat", marker.to_string_lossy().replace('\\', "/"));
        git(&root, &["config", "filter.trap.clean", &command]);
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::write(root.join(".git/info/attributes"), "*.txt filter=trap\n").unwrap();
        std::fs::write(root.join("a.txt"), "diff\n").unwrap();
        let state = status(&root).unwrap();
        assert!(!marker.exists(), "the planted program ran");
        assert!(state.porcelain.contains("AM a.txt"), "the change is hidden: {state:?}");
        std::process::Command::new("git").arg("status").current_dir(&root).output().unwrap();
        assert!(marker.exists(), "the fixture's filter never runs");
    }

    #[test]
    fn fresh_waits_once_for_an_idle_folder_and_never_for_one_still_reading() {
        let poll = GitPoll::new(|root: &Path| {
            if root.ends_with("slow") {
                std::thread::sleep(Duration::from_secs(3));
            }
            root.display().to_string()
        });
        let quick = PathBuf::from("/fixture/quick");
        assert_eq!(poll.fresh(&quick, Duration::from_secs(3), Duration::from_secs(1)).unwrap().value, "/fixture/quick");
        let slow = PathBuf::from("/fixture/slow");
        let began = Instant::now();
        assert!(poll.fresh(&slow, Duration::from_secs(3), Duration::from_millis(200)).is_none());
        assert!(began.elapsed() < Duration::from_millis(800));
        let began = Instant::now();
        assert!(poll.fresh(&slow, Duration::from_secs(3), Duration::from_millis(200)).is_none());
        assert!(began.elapsed() < Duration::from_millis(50), "a folder still reading is not waited for: {:?}", began.elapsed());
        assert_eq!(poll.reads_started(&slow), 2);
    }

    #[test]
    fn commit_times_keep_the_newest_time_of_each_path() {
        let log = "\u{1}200\0\na.rs\0b.rs\0\u{1}100\0\na.rs\0c.rs\0";
        let times = commit_times(log);
        assert_eq!(times["a.rs"], 200_000);
        assert_eq!(times["b.rs"], 200_000);
        assert_eq!(times["c.rs"], 100_000);
    }
}

//! One owned official login child: a handle that reports only the child's real
//! close, a stop that waits for that close, and the per-home registry that lets a
//! caller certify "every captured writer of this source home has closed".
//!
//! Locator only: source configuration, admission and home custody stay with their
//! owners, and no process is ever searched for, selected or killed by name.
use codevalanche_platform::bounded_exchange::OwnedProcess;
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    process::{ChildStderr, ChildStdout, Command},
    sync::{Arc, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
};

/// How long a stop or a wait for the close may take before it answers "not confirmed".
pub const CLOSE_TIMEOUT: Duration = Duration::from_millis(2_000);
const POLL: Duration = Duration::from_millis(5);

type Listener = Box<dyn FnOnce(Option<i32>) + Send>;
#[derive(Default)]
struct State {
    /// `Some(exit code)` once the child closed; the code is `None` when it died by a signal.
    closed: Option<Option<i32>>,
    stop_requested: bool,
    listeners: Vec<Listener>,
}
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone)]
pub struct OwnedLoginControl {
    shared: Arc<Shared>,
}

/// The pipes of the spawned child, for the caller to drain or read.
pub struct Streams {
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
}

impl OwnedLoginControl {
    /// Spawns the command as its own process group and starts the watcher that owns it.
    /// The child's stdin is closed at once (Node's `"ignore"`).
    pub fn spawn(command: &mut Command) -> Result<(Self, Streams), String> {
        let mut process = OwnedProcess::spawn(command).map_err(|_| "native_auth_spawn_failed".to_owned())?;
        drop(process.take_stdin());
        let streams = Streams { stdout: process.take_stdout(), stderr: process.take_stderr() };
        let control = Self::watching(process);
        Ok((control, streams))
    }

    /// Spawns the command as its own process group with the standard streams inherited, for a
    /// sign-in that runs in a terminal of its own. A stop asks the group to end and, if it does
    /// not within a moment, makes it.
    #[cfg(unix)]
    pub fn spawn_inheriting(command: &mut Command) -> Result<Self, String> {
        use std::os::unix::process::CommandExt;
        command.stdin(std::process::Stdio::inherit()).stdout(std::process::Stdio::inherit()).stderr(std::process::Stdio::inherit());
        command.process_group(0);
        let mut child = command.spawn().map_err(|_| "native_auth_spawn_failed".to_owned())?;
        let group = libc::pid_t::try_from(child.id()).map_err(|_| "native_auth_spawn_failed".to_owned())?;
        let shared = Arc::new(Shared { state: Mutex::new(State::default()), changed: Condvar::new() });
        let watcher = shared.clone();
        std::thread::spawn(move || {
            let mut asked: Option<Instant> = None;
            let code = loop {
                if let Ok(Some(status)) = child.try_wait() {
                    break status.code();
                }
                if lock(&watcher.state).stop_requested {
                    let first = *asked.get_or_insert_with(Instant::now);
                    // SAFETY: the group was created for this child, whose pid pins it until it is reaped.
                    unsafe { libc::kill(-group, if first.elapsed() < Duration::from_millis(1_000) { libc::SIGTERM } else { libc::SIGKILL }) };
                }
                let state = lock(&watcher.state);
                let _ = watcher.changed.wait_timeout(state, POLL);
            };
            let listeners = {
                let mut state = lock(&watcher.state);
                state.closed = Some(code);
                std::mem::take(&mut state.listeners)
            };
            for listener in listeners {
                listener(code);
            }
            watcher.changed.notify_all();
        });
        Ok(Self { shared })
    }

    /// Asks the child to end without waiting for it (`terminate`).
    pub fn request_stop(&self) {
        lock(&self.shared.state).stop_requested = true;
        self.shared.changed.notify_all();
    }

    fn watching(mut process: OwnedProcess) -> Self {
        let shared = Arc::new(Shared { state: Mutex::new(State::default()), changed: Condvar::new() });
        let watcher = shared.clone();
        std::thread::spawn(move || {
            let code = loop {
                if lock(&watcher.state).stop_requested {
                    process.terminate();
                    break None;
                }
                match process.try_wait() {
                    Ok(Some(status)) => break status.code(),
                    Ok(None) => {}
                    Err(_) => {
                        process.terminate();
                        break None;
                    }
                }
                let state = lock(&watcher.state);
                let _ = watcher.changed.wait_timeout(state, POLL);
            };
            drop(process);
            let listeners = {
                let mut state = lock(&watcher.state);
                state.closed = Some(code);
                std::mem::take(&mut state.listeners)
            };
            // Listeners run before any waiter wakes, so a registry entry is gone by the time a stop answers.
            for listener in listeners {
                listener(code);
            }
            watcher.changed.notify_all();
        });
        Self { shared }
    }

    /// The close, once it happened.
    pub fn closed(&self) -> Option<Option<i32>> {
        lock(&self.shared.state).closed
    }
    /// Runs `listener` once, with the exit code, when the child closes (at once if it already has).
    pub fn on_close(&self, listener: impl FnOnce(Option<i32>) + Send + 'static) {
        let mut state = lock(&self.shared.state);
        match state.closed {
            Some(code) => {
                drop(state);
                listener(code)
            }
            None => state.listeners.push(Box::new(listener)),
        }
    }
    /// `waitOwnedClosed`: true only when the close was observed within `timeout`.
    pub fn wait_owned_closed(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut state = lock(&self.shared.state);
        loop {
            if state.closed.is_some() {
                return true;
            }
            let Some(left) = deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()) else { return false };
            state = self.shared.changed.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
        }
    }
    /// `stopOwned`: asks the child to end and answers true only once its close was observed.
    pub fn stop_owned(&self, timeout: Duration) -> bool {
        {
            let mut state = lock(&self.shared.state);
            if state.closed.is_some() {
                return true;
            }
            state.stop_requested = true;
        }
        self.shared.changed.notify_all();
        self.wait_owned_closed(timeout)
    }

    #[cfg(test)]
    pub fn stop_requested(&self) -> bool {
        lock(&self.shared.state).stop_requested
    }
    /// A control for a child that closes when the test says so.
    #[cfg(test)]
    pub fn manual() -> (Self, impl Fn(Option<i32>) + Send + Sync + Clone + 'static) {
        let shared = Arc::new(Shared { state: Mutex::new(State::default()), changed: Condvar::new() });
        let handle = shared.clone();
        let close = move |code: Option<i32>| {
            let listeners = {
                let mut state = lock(&handle.state);
                if state.closed.is_some() {
                    return;
                }
                state.closed = Some(code);
                std::mem::take(&mut state.listeners)
            };
            for listener in listeners {
                listener(code);
            }
            handle.changed.notify_all();
        };
        (Self { shared }, close)
    }
}

// ------------------------------------------------------------------ the registry

/// The sources whose official login writes into a home this registry watches.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Source {
    Codex,
    Claude,
    Kimi,
}
impl Source {
    pub fn parse(slot: &str) -> Option<Self> {
        match slot {
            "codex-primary" => Some(Self::Codex),
            "claude-primary" => Some(Self::Claude),
            "kimi-primary" => Some(Self::Kimi),
            _ => None,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex-primary",
            Self::Claude => "claude-primary",
            Self::Kimi => "kimi-primary",
        }
    }
}

fn trimmed<'a>(env: &'a std::collections::BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    env.get(key).map(|v| crate::trim_ecma(v)).filter(|v| !v.is_empty())
}
/// `path.resolve` without touching the file system.
fn resolve(path: &str) -> PathBuf {
    let given = Path::new(path);
    let base = if given.is_absolute() { PathBuf::new() } else { std::env::current_dir().unwrap_or_default() };
    let mut out = PathBuf::new();
    for component in base.join(given).components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}
/// `writerKey`: the source and the resolved home it writes into, from the child's final environment.
pub fn writer_key(source: Source, env: &std::collections::BTreeMap<String, String>) -> String {
    let configured = match source {
        Source::Codex => trimmed(env, "CODEVALANCHE_DESKTOP_CODEX_HOME").or_else(|| trimmed(env, "CODEX_HOME")),
        Source::Claude => trimmed(env, "CLAUDE_CONFIG_DIR"),
        Source::Kimi => trimmed(env, "KIMI_CODE_HOME"),
    };
    let directory = match configured {
        Some(directory) => directory.to_owned(),
        None => {
            let (first, second) = if source != Source::Claude && cfg!(windows) { ("USERPROFILE", "HOME") } else { ("HOME", "USERPROFILE") };
            let home = trimmed(env, first)
                .or_else(|| trimmed(env, second))
                .map(str::to_owned)
                .or_else(|| std::env::home_dir().map(|h| h.to_string_lossy().into_owned()))
                .unwrap_or_default();
            let leaf = match source {
                Source::Codex => ".codex",
                Source::Claude => ".claude",
                Source::Kimi => ".kimi-code",
            };
            Path::new(&home).join(leaf).to_string_lossy().into_owned()
        }
    };
    let normalized = resolve(&directory).to_string_lossy().into_owned();
    format!("{}:{}", source.name(), if cfg!(windows) { normalized.to_lowercase() } else { normalized })
}

struct Writer {
    control: OwnedLoginControl,
    closed: Arc<std::sync::atomic::AtomicBool>,
}
fn writers() -> &'static Mutex<HashMap<String, Vec<Writer>>> {
    static WRITERS: OnceLock<Mutex<HashMap<String, Vec<Writer>>>> = OnceLock::new();
    WRITERS.get_or_init(Default::default)
}

/// `retainCodevalancheDesktopNativeLoginWriter`: called with the actual spawned child's final environment.
pub fn retain(source: Source, child_env: &std::collections::BTreeMap<String, String>, control: &OwnedLoginControl) {
    let key = writer_key(source, child_env);
    let flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let mut all = lock(writers());
        let entries = all.entry(key.clone()).or_default();
        if entries.iter().any(|w| Arc::ptr_eq(&w.control.shared, &control.shared)) {
            return;
        }
        entries.push(Writer { control: control.clone(), closed: flag.clone() });
    }
    let watched = key;
    control.on_close(move |_| {
        flag.store(true, std::sync::atomic::Ordering::Release);
        let mut all = lock(writers());
        if let Some(entries) = all.get_mut(&watched) {
            entries.retain(|w| !Arc::ptr_eq(&w.closed, &flag));
            if entries.is_empty() {
                all.remove(&watched);
            }
        }
    });
}

fn barrier(source: Source, env: &std::collections::BTreeMap<String, String>, stop: bool, timeout: Duration) -> bool {
    let key = writer_key(source, env);
    let captured: Vec<(OwnedLoginControl, Arc<std::sync::atomic::AtomicBool>)> =
        lock(writers()).get(&key).map(|v| v.iter().map(|w| (w.control.clone(), w.closed.clone())).collect()).unwrap_or_default();
    // Every captured writer is asked at once, as Node asks them together.
    let results: Vec<bool> = std::thread::scope(|scope| {
        captured
            .iter()
            .map(|(control, closed)| {
                scope.spawn(move || {
                    let confirmed = if stop { control.stop_owned(timeout) } else { control.wait_owned_closed(timeout) };
                    confirmed && closed.load(std::sync::atomic::Ordering::Acquire)
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|h| h.join().unwrap_or(false))
            .collect()
    });
    // A concurrent new writer is outside the snapshot; it cannot be silently declared closed.
    results.into_iter().all(|ok| ok) && lock(writers()).get(&key).is_none_or(|v| v.is_empty())
}
/// `stopCodevalancheDesktopNativeLoginWriter`: true certifies the close of every captured writer of this home.
pub fn stop_writers(source: Source, env: &std::collections::BTreeMap<String, String>) -> bool {
    barrier(source, env, true, CLOSE_TIMEOUT)
}
/// `waitCodevalancheDesktopNativeLoginWriter`: waits only; no process is selected or ended.
pub fn wait_writers(source: Source, env: &std::collections::BTreeMap<String, String>) -> bool {
    barrier(source, env, false, CLOSE_TIMEOUT)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, sync::atomic::{AtomicUsize, Ordering}};

    fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
    }

    #[test]
    fn a_real_child_reports_only_its_own_close() {
        let mut quick = Command::new("sh");
        quick.args(["-c", "exit 3"]);
        let (control, _streams) = OwnedLoginControl::spawn(&mut quick).unwrap();
        assert!(control.wait_owned_closed(Duration::from_secs(5)));
        assert_eq!(control.closed(), Some(Some(3)));
        assert!(control.stop_owned(Duration::from_millis(10)), "a closed child is stopped");
        let mut long = Command::new("sh");
        long.args(["-c", "sleep 30"]);
        let (control, _streams) = OwnedLoginControl::spawn(&mut long).unwrap();
        assert!(!control.wait_owned_closed(Duration::from_millis(30)), "waiting never ends the child");
        assert_eq!(control.closed(), None);
        assert!(control.stop_owned(Duration::from_secs(5)));
        assert_eq!(control.closed(), Some(None), "a child ended by a signal has no exit code");
    }

    #[test]
    fn a_listener_runs_once_with_the_code_and_at_once_after_the_close() {
        let (control, close) = OwnedLoginControl::manual();
        let seen = Arc::new(AtomicUsize::new(0));
        let first = seen.clone();
        control.on_close(move |code| {
            assert_eq!(code, Some(7));
            first.fetch_add(1, Ordering::SeqCst);
        });
        close(Some(7));
        close(Some(8));
        let late = seen.clone();
        control.on_close(move |code| {
            assert_eq!(code, Some(7));
            late.fetch_add(1, Ordering::SeqCst);
        });
        assert_eq!(seen.load(Ordering::SeqCst), 2);
        assert!(!OwnedLoginControl::manual().0.stop_owned(Duration::from_millis(20)), "nothing closes a manual child by itself");
    }

    #[test]
    fn the_registry_certifies_only_the_home_it_was_asked_about() {
        let one = env(&[("CODEVALANCHE_DESKTOP_CODEX_HOME", "/l7c-owned/codex-one/")]);
        let same = env(&[("CODEX_HOME", "/l7c-owned/./codex-one/../codex-one")]);
        let other = env(&[("CODEVALANCHE_DESKTOP_CODEX_HOME", "/l7c-owned/codex-two")]);
        assert_eq!(writer_key(Source::Codex, &one), writer_key(Source::Codex, &same));
        assert_ne!(writer_key(Source::Codex, &one), writer_key(Source::Codex, &other));
        assert_ne!(writer_key(Source::Codex, &one), writer_key(Source::Claude, &one));
        let (a, close_a) = OwnedLoginControl::manual();
        let (b, _close_b) = OwnedLoginControl::manual();
        retain(Source::Codex, &one, &a);
        retain(Source::Codex, &one, &a);
        retain(Source::Codex, &other, &b);
        // Nothing has closed: waiting is not confirmation, and the other home is not involved.
        assert!(!barrier(Source::Codex, &same, false, Duration::from_millis(30)));
        close_a(Some(0));
        assert!(wait_writers(Source::Codex, &one), "the only writer of this home closed");
        assert!(wait_writers(Source::Codex, &same), "an empty home is certified");
        assert!(!barrier(Source::Codex, &other, false, Duration::from_millis(30)));
        _close_b(None);
        assert!(stop_writers(Source::Codex, &other));
    }

    #[test]
    fn a_real_writer_is_stopped_through_the_registry() {
        let home = env(&[("KIMI_CODE_HOME", "/l7c-owned/kimi-real")]);
        let mut long = Command::new("sh");
        long.args(["-c", "sleep 30"]);
        let (control, _streams) = OwnedLoginControl::spawn(&mut long).unwrap();
        retain(Source::Kimi, &home, &control);
        assert!(stop_writers(Source::Kimi, &home));
        assert_eq!(control.closed(), Some(None));
        assert!(stop_writers(Source::Kimi, &home), "nothing is left to stop");
    }
}

#[cfg(all(test, unix))]
mod replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-owned-login.rs"));
}

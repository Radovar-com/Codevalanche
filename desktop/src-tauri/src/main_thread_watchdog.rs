//! Owner, 9 Nov 2026 (1.1.41): opening one project froze the window until
//! Windows closed the app, while every request kept being answered, and no
//! log line said what the window thread was doing. A background thread now
//! asks the window thread for a no-op every three seconds; when the answer is late
//! by more than `STALL`, it writes `main_thread_stall` with how long the
//! thread was away and what work it had last begun, if that work named itself
//! with `running`.

use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

/// How late the window thread may answer before a line is written.
pub(crate) const STALL: Duration = Duration::from_secs(2);
const PERIOD: Duration = Duration::from_secs(3);

static RUNNING: Mutex<Option<(&'static str, Instant)>> = Mutex::new(None);

/// Names the work the window thread is about to do, until the guard drops.
pub(crate) fn running(name: &'static str) -> Running {
    let previous = RUNNING.lock().ok().and_then(|mut slot| slot.replace((name, Instant::now())));
    Running { previous }
}

pub(crate) struct Running {
    previous: Option<(&'static str, Instant)>,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(mut slot) = RUNNING.lock() {
            *slot = self.previous.take();
        }
    }
}

fn current() -> Option<(&'static str, u64)> {
    RUNNING
        .lock()
        .ok()
        .and_then(|slot| *slot)
        .map(|(name, since)| (name, since.elapsed().as_millis() as u64))
}

pub(crate) type Post = dyn Fn(Box<dyn FnOnce() + Send>) -> Result<(), ()> + Send;

/// One check: post a no-op and wait for it. `Some(details)` when it was late.
/// `Err(())` when the window thread is gone (the app is closing).
#[cfg(test)]
pub(crate) fn check(post: &Post, stall: Duration) -> Result<Option<serde_json::Value>, ()> {
    check_visible(post, stall, &|| true, || {})
}

fn check_visible(post: &Post, stall: Duration, mut active: impl FnMut() -> bool, reported: impl FnOnce()) -> Result<Option<serde_json::Value>, ()> {
    let (answered, answer) = mpsc::sync_channel::<()>(1);
    let mut posted = Instant::now();
    post(Box::new(move || {
        let _ = answered.send(());
    }))?;
    // Only one posted no-op, even across a long freeze. A missed timer
    // while asleep is not a missed response from an awake window.
    loop {
        let wall = std::time::SystemTime::now();
        match answer.recv_timeout(stall) {
            Ok(()) => return Ok(None),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(()),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        let delayed = wall.elapsed().map_or(true, |elapsed| elapsed > stall + Duration::from_secs(1));
        if active() && !delayed { break; }
        posted = Instant::now();
    }
    let during = current();
    let begun = serde_json::json!({
            "lateMs": posted.elapsed().as_millis() as u64,
            "running": during.map(|(name, _)| name),
            "runningForMs": during.map(|(_, ms)| ms),
    });
    crate::logging::warn("main_thread_stall_begun", Some(begun.clone()));
    crate::server_error_journal::crash_box::note_stall("main_thread_stall", begun);
    reported();
    // Keep observing the engine while this one dispatch is outstanding.
    // A window freeze must not hide an independent listener stall or recovery.
    loop {
        match answer.recv_timeout(stall) {
            Ok(()) => break,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(()),
            Err(mpsc::RecvTimeoutError::Timeout) => { active(); }
        }
    }
    let details = serde_json::json!({
        "stalledMs": posted.elapsed().as_millis() as u64,
        "running": during.map(|(name, _)| name),
        "runningForMs": during.map(|(_, ms)| ms),
    });
    crate::server_error_journal::crash_box::note_stall("main_thread_recovered", details.clone());
    Ok(Some(details))
}

fn watch(post: Box<Post>, stall: Duration, period: Duration, active: impl Fn() -> bool, stopped: impl Fn() -> bool,
    mut engine: Option<crate::proxy::engine_link::EngineLink>, log: impl Fn(serde_json::Value)) {
    let mut observe = || {
        let visible = active();
        if let Some(link) = engine.as_mut() {
            link.observe(Instant::now(), visible);
        }
        visible
    };
    loop {
        if stopped() { return; }
        if !observe() {
            std::thread::sleep(period);
            continue;
        }
        match check_visible(post.as_ref(), stall, &mut observe, || {}) {
            Ok(Some(details)) => log(details),
            Ok(None) => {}
            Err(()) => return,
        }
        std::thread::sleep(period);
    }
}

/// Starts the watchdog for this app's window thread.
pub(crate) fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>, engine: Option<crate::proxy::engine_link::EngineLink>) {
    use tauri::Manager;
    let closer = app.clone();
    let stopped = move || closer.try_state::<crate::window::close_shutdown::CloseShutdown>().is_some_and(|s| s.is_complete());
    let observer = app.clone();
    let active = move || {
        !observer.try_state::<crate::window::close_shutdown::CloseShutdown>().is_some_and(|s| s.has_started())
            && observer.try_state::<crate::window::page_watchdog::StudioPageWatchdog>().is_some_and(|w| w.observing())
    };
    let post: Box<Post> = Box::new(move |task| app.run_on_main_thread(task).map_err(|_| ()));
    let _ = std::thread::Builder::new().name("main-thread-watchdog".into()).spawn(move || {
        watch(post, STALL, PERIOD, active, stopped, engine, |details| crate::logging::warn("main_thread_stall", Some(details)));
    });
}

// Both the inventory and the direct witness exercise the one process-wide
// current-work slot. They must own it for the duration of a synthetic stall.
#[cfg(test)]
static TEST_WINDOW: Mutex<()> = Mutex::new(());

/// The test window cannot resume before the first timeout has been observed.
/// A slow scheduler therefore cannot produce a missing or misnamed operation.
#[cfg(test)]
pub(crate) fn witnessed_stall(name: &'static str) -> serde_json::Value {
    let _window = TEST_WINDOW.lock().unwrap_or_else(|e| e.into_inner());
    let (post, queue) = tests::window_thread();
    let bound = Duration::from_secs(30);
    assert_eq!(check(post.as_ref(), bound).unwrap(), None);
    let (ready, started) = mpsc::sync_channel(0);
    let (release, blocked) = mpsc::sync_channel(0);
    queue.send(Box::new(move || {
        let _named = running(name);
        ready.send(()).unwrap();
        blocked.recv_timeout(bound).unwrap();
    })).unwrap();
    started.recv_timeout(bound).unwrap();
    let stall = Duration::from_millis(50);
    let details = check_visible(post.as_ref(), stall, &|| true, || release.send(()).unwrap())
        .unwrap().expect("late");
    assert_eq!(current(), None, "the name ends with its work");
    assert_eq!(check(post.as_ref(), bound).unwrap(), None);
    details
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A stand-in window thread that runs posted work in order.
    pub(super) fn window_thread() -> (Box<Post>, mpsc::Sender<Box<dyn FnOnce() + Send>>) {
        let (send, receive) = mpsc::channel::<Box<dyn FnOnce() + Send>>();
        std::thread::spawn(move || {
            while let Ok(task) = receive.recv() {
                task();
            }
        });
        let poster = send.clone();
        (Box::new(move |task| poster.send(task).map_err(|_| ())), send)
    }

    #[test]
    fn a_window_thread_away_longer_than_the_stall_is_named_with_the_work_it_began() {
        let details = witnessed_stall("user_browser.invoke");
        assert!(details["stalledMs"].as_u64().unwrap() >= 50, "{details}");
        assert_eq!(details["running"], "user_browser.invoke");
    }

    #[test]
    fn blocked_window_is_reported_before_release_and_recovers_once_in_a_child() {
        const CHILD: &str = "P28_WINDOW_CHILD";
        if let Some(dir) = std::env::var_os(CHILD) {
            let root = std::path::Path::new(&dir);
            crate::server_error_journal::install(root, crate::server_error_journal::crash_box::start(root));
            let (post, queue) = window_thread();
            let (ready, started) = mpsc::sync_channel(0);
            let (release, blocked) = mpsc::sync_channel(0);
            queue.send(Box::new(move || {
                let _guard = running("terminal.conversation");
                ready.send(()).unwrap();
                let _ = blocked.recv_timeout(Duration::from_secs(10));
            })).unwrap();
            started.recv_timeout(Duration::from_secs(10)).unwrap();
            let worker = std::thread::spawn(move || check(post.as_ref(), Duration::from_millis(100)));
            let boxes = root.join("logs/crash-box");
            let deadline = Instant::now() + Duration::from_secs(6);
            while !boxes.is_dir() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(boxes.is_dir(), "no report before the window resumes");
            release.send(()).unwrap();
            assert!(worker.join().unwrap().unwrap().is_some());
            crate::server_error_journal::crash_box::end_session();
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "main_thread_watchdog::tests::blocked_window_is_reported_before_release_and_recovers_once_in_a_child", "--nocapture"])
            .env(CHILD, root.path())
            .env("APPDATA", root.path())
            .env("LOCALAPPDATA", root.path())
            .current_dir(root.path())
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let mut reasons = Vec::new();
        for entry in std::fs::read_dir(root.path().join("logs/crash-box")).unwrap() {
            let report: serde_json::Value = serde_json::from_slice(&std::fs::read(entry.unwrap().path()).unwrap()).unwrap();
            assert_eq!(report["detail"]["running"], "terminal.conversation");
            reasons.push(report["reason"].as_str().unwrap().to_string());
        }
        reasons.sort();
        assert_eq!(reasons, ["main_thread_recovered", "main_thread_stall"]);
    }

    #[test]
    fn one_post_keeps_sampling_the_engine_until_the_window_answers() {
        let (post, queue) = window_thread();
        let (release, blocked) = mpsc::sync_channel(1);
        queue.send(Box::new(move || {
            // Safety bound for a broken observer which never asks again.
            let _ = blocked.recv_timeout(Duration::from_secs(2));
        })).unwrap();
        let posts = std::sync::atomic::AtomicUsize::new(0);
        let once = move |task| {
            assert_eq!(posts.fetch_add(1, std::sync::atomic::Ordering::SeqCst), 0);
            post(task)
        };
        let samples = std::cell::Cell::new(0);
        let check_link = || {
            samples.set(samples.get() + 1);
            if samples.get() == 2 { release.send(()).unwrap(); }
            true
        };
        let details = check_visible(&once, Duration::from_millis(40), &check_link, || {}).unwrap().unwrap();
        assert!(samples.get() >= 2, "engine observation stopped at the first missed reply");
        assert!(details["stalledMs"].as_u64().unwrap() >= 80);
    }

    #[test]
    fn the_watchdog_ends_when_the_window_thread_is_gone() {
        let lines = Arc::new(Mutex::new(0));
        let counted = Arc::clone(&lines);
        let post: Box<Post> = Box::new(|_| Err(()));
        watch(post, Duration::from_millis(50), Duration::from_millis(1), || true, || false, None, move |_| *counted.lock().unwrap() += 1);
        assert_eq!(*lines.lock().unwrap(), 0);
    }
}

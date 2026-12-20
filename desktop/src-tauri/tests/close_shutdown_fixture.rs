//! Standalone native fixture. Compile this file with rustc --test, not the shell.
//! Its HWND lives on a private desktop which is never switched onto the screen.

#[path = "../src/window/close_shutdown.rs"]
mod close_shutdown;
/// `close_shutdown` asks its sibling to reopen the app after a close (5ac7e04803).
/// This fixture never asks for a reopen (`reopen_after_close::request`), so the
/// shell's own function would do nothing here either; it also needs the shell's
/// launcher, which this standalone fixture does not compile.
mod reopen_after_close {
    pub fn spawn_if_requested() {}
}

use close_shutdown::{CloseShutdown, RequestOutcome};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

#[cfg(windows)]
mod native {
    use std::ffi::c_void;
    type Handle = *mut c_void;
    #[link(name = "user32")]
    extern "system" {
        fn CreateDesktopW(
            name: *const u16,
            device: *const u16,
            mode: Handle,
            flags: u32,
            access: u32,
            attrs: Handle,
        ) -> Handle;
        fn SetThreadDesktop(desktop: Handle) -> i32;
        fn CloseDesktop(desktop: Handle) -> i32;
        fn CreateWindowExW(
            ex: u32,
            class: *const u16,
            title: *const u16,
            style: u32,
            x: i32,
            y: i32,
            w: i32,
            h: i32,
            parent: Handle,
            menu: Handle,
            instance: Handle,
            param: Handle,
        ) -> Handle;
        fn ShowWindow(window: Handle, command: i32) -> i32;
        fn IsWindowVisible(window: Handle) -> i32;
        fn DestroyWindow(window: Handle) -> i32;
    }
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    pub struct Window {
        window: Handle,
        desktop: Handle,
    }
    impl Window {
        pub fn new(label: &str) -> Self {
            let name = wide(&format!("cv-close-{}-{label}", std::process::id()));
            let class = wide("STATIC");
            // SAFETY: all pointers are local NUL-terminated strings; the fresh
            // fixture thread has no windows. This desktop is never activated.
            unsafe {
                let desktop = CreateDesktopW(
                    name.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null_mut(),
                    0,
                    0x1000_0000,
                    std::ptr::null_mut(),
                );
                assert!(!desktop.is_null(), "create private fixture desktop");
                assert_ne!(SetThreadDesktop(desktop), 0, "join private fixture desktop");
                let window = CreateWindowExW(
                    0,
                    class.as_ptr(),
                    class.as_ptr(),
                    0x1000_0000,
                    0,
                    0,
                    100,
                    100,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                assert!(!window.is_null(), "create own native window");
                assert_ne!(IsWindowVisible(window), 0);
                Self { window, desktop }
            }
        }
        pub fn hide(&self) -> Result<(), String> {
            // SAFETY: called only on this fixture window's owning thread.
            unsafe {
                ShowWindow(self.window, 0);
                if IsWindowVisible(self.window) != 0 {
                    return Err("fixture_hide_failed".into());
                }
            }
            Ok(())
        }
        pub fn show(&self) {
            // SAFETY: called only on this fixture window's owning thread.
            unsafe {
                ShowWindow(self.window, 8);
            }
        }
        pub fn visible(&self) -> bool {
            // SAFETY: a live window owned by this fixture thread.
            unsafe { IsWindowVisible(self.window) != 0 }
        }
    }
    impl Drop for Window {
        fn drop(&mut self) {
            // SAFETY: destroy only this fixture's HWND; never enumerate or touch
            // the interactive desktop. Windows releases the desktop on thread exit.
            unsafe {
                DestroyWindow(self.window);
                CloseDesktop(self.desktop);
            }
        }
    }
}

#[cfg(windows)]
#[test]
fn blocked_cleanup_hides_native_window_before_300ms_and_waits_for_durable_ack() {
    std::thread::spawn(|| {
        let window = native::Window::new("blocked-cleanup");
        let owner = CloseShutdown::default();
        let (ack, durable_ack) = mpsc::channel();
        let (exit, exited) = mpsc::channel();
        let (failed, failures) = mpsc::channel();
        let (started, cleanup_started) = mpsc::channel();
        let (release, delay) = mpsc::channel();
        // Bound the fixture's blocked I/O even on the RED baseline so it cannot
        // strand a test. Production ordinary close has no forced-exit deadline.
        let unblock = std::thread::spawn(move || {
            delay.recv_timeout(Duration::from_secs(2)).unwrap();
            std::thread::sleep(Duration::from_millis(650));
            ack.send(()).unwrap();
        });
        let requested = Instant::now();
        let acknowledged = Arc::new(AtomicBool::new(false));
        let worker_ack = acknowledged.clone();
        let mut hidden_at = Duration::MAX;
        let outcome = owner.request_close(
            || { window.hide()?; hidden_at = requested.elapsed(); Ok(()) },
            || false,
            move || {
                started.send(()).unwrap();
                release.send(()).unwrap();
                durable_ack.recv_timeout(Duration::from_secs(3)).map_err(|_| "fixture_ack_missing".to_owned())?;
                worker_ack.store(true, Ordering::Release);
                Ok(())
            },
            move || { exit.send((requested.elapsed(), acknowledged.load(Ordering::Acquire))).unwrap(); },
            move || { failed.send(()).unwrap(); true },
            || panic!("windowless exit with a live window"),
        ).unwrap();
        let returned_at = requested.elapsed();
        cleanup_started.recv_timeout(Duration::from_secs(2)).unwrap();
        let early_exit = exited.recv_timeout(Duration::from_millis(100)).ok();
        unblock.join().unwrap();
        let (exit_at, exit_after_ack) = early_exit.unwrap_or_else(|| exited.recv_timeout(Duration::from_secs(2)).unwrap());
        eprintln!("native_close hide_us={} handler_us={} cleanup_block_ms=650 exit_ms={} exit_after_ack={exit_after_ack}", hidden_at.as_micros(), returned_at.as_micros(), exit_at.as_millis());
        assert_eq!(outcome, RequestOutcome::Started);
        assert!(!window.visible());
        assert!(hidden_at < Duration::from_millis(300), "native window hidden late: {hidden_at:?}");
        assert!(returned_at < Duration::from_millis(300), "UI close callback blocked: {returned_at:?}");
        assert!(exit_after_ack, "process exit happened before durable ACK");
        assert!(exit_at >= Duration::from_millis(650));
        assert!(failures.try_recv().is_err());
        assert!(owner.is_complete());
    }).join().unwrap();
}

#[cfg(windows)]
#[test]
fn confirmation_holds_cleanup_and_cancel_can_restore_the_native_window() {
    std::thread::spawn(|| {
        let window = native::Window::new("confirmation");
        let owner = CloseShutdown::default();
        let (cleanup, reached) = mpsc::channel();
        let outcome = owner
            .request_close(
                || window.hide(),
                || {
                    assert!(!window.visible(), "hide must precede the Running census");
                    true
                },
                move || {
                    cleanup.send(()).unwrap();
                    Ok(())
                },
                || panic!("unconfirmed close exited"),
                || panic!("fixture failed"),
                || panic!("fixture windowless exit"),
            )
            .unwrap();
        assert_eq!(outcome, RequestOutcome::Held);
        assert!(!owner.has_started());
        assert!(
            reached.try_recv().is_err(),
            "cleanup ran before confirmation"
        );
        window.show(); // Same action used by Showing/Stay, without a real dialog.
        assert!(window.visible(), "Cancel must leave a usable window");
    })
    .join()
    .unwrap();
}

#[test]
fn duplicate_close_does_not_start_another_shutdown_and_exit_is_not_permitted_yet() {
    let owner = Arc::new(CloseShutdown::default());
    let (release, wait) = mpsc::channel();
    let (exit, exited) = mpsc::channel();
    assert_eq!(
        owner
            .request_close(
                || Ok(()),
                || false,
                move || {
                    wait.recv_timeout(Duration::from_secs(2)).unwrap();
                    Ok(())
                },
                move || {
                    exit.send(()).unwrap();
                },
                || panic!("cleanup failed"),
                || panic!("cleanup windowless exit")
            )
            .unwrap(),
        RequestOutcome::Started
    );
    assert!(owner.has_started());
    assert!(!owner.is_complete());
    assert_eq!(
        owner
            .request_close(
                || Ok(()),
                || panic!("asked during shutdown"),
                || panic!("duplicate cleanup"),
                || panic!("duplicate exit"),
                || true,
                || panic!("duplicate windowless exit")
            )
            .unwrap(),
        RequestOutcome::AlreadyStarted
    );
    release.send(()).unwrap();
    exited.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(owner.is_complete());
}

#[test]
fn cleanup_failure_never_exits_and_allows_a_later_retry() {
    let owner = CloseShutdown::default();
    let (failed, failures) = mpsc::channel();
    owner
        .request_close(
            || Ok(()),
            || false,
            || Err("fixture_sync_failed".into()),
            || panic!("failed durable cleanup exited"),
            move || {
                failed.send(()).unwrap();
                true
            },
            || panic!("retained close exited although its window was restored"),
        )
        .unwrap();
    failures.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(!owner.has_started());
    assert!(!owner.is_complete());
    let (exit, exited) = mpsc::channel();
    owner
        .request_close(
            || Ok(()),
            || false,
            || Ok(()),
            move || {
                exit.send(()).unwrap();
            },
            || panic!("retry failed"),
            || panic!("retry windowless exit"),
        )
        .unwrap();
    exited.recv_timeout(Duration::from_secs(2)).unwrap();
}

#[test]
fn failed_hide_cannot_start_cleanup_or_release_the_process() {
    let owner = CloseShutdown::default();
    assert!(owner
        .request_close(
            || Err("fixture_window_unavailable".into()),
            || panic!("asked after hide failed"),
            || panic!("cleanup after hide failed"),
            || panic!("exit after hide failed"),
            || true,
            || panic!("windowless exit after hide failed")
        )
        .is_err());
    assert!(!owner.has_started());
}

#[test]
fn ordinary_close_keeps_the_process_past_the_old_five_second_deadline() {
    let owner = CloseShutdown::default();
    let (release, ack) = mpsc::channel();
    let (exit, exited) = mpsc::channel();
    owner
        .request_close(
            || Ok(()),
            || false,
            move || {
                ack.recv_timeout(Duration::from_secs(8)).unwrap();
                Ok(())
            },
            move || {
                exit.send(()).unwrap();
            },
            || panic!("blocked cleanup failed"),
            || panic!("blocked cleanup windowless exit"),
        )
        .unwrap();
    assert!(
        exited.recv_timeout(Duration::from_millis(5_150)).is_err(),
        "ordinary close exited before durable cleanup"
    );
    assert!(owner.has_started());
    assert!(!owner.is_complete());
    release.send(()).unwrap();
    exited.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(owner.is_complete());
}

/// Destroyed (OS destruction) starts the cleanup with no window to hide; the
/// last-window ExitRequested is prevented while the worker runs. If that
/// cleanup then fails there is no window to restore and no close left to
/// retry, so retaining the process would leave it alive forever, invisible.
#[test]
fn failed_cleanup_without_a_window_to_restore_still_leaves_the_process() {
    let owner = CloseShutdown::default();
    let (left, windowless) = mpsc::channel();
    owner
        .request_close(
            || Ok(()),
            || false,
            || Err("runtime_truth_unknown".into()),
            || panic!("a failed durable barrier took the durable exit"),
            || false, // the Studio is already destroyed: nothing was restored
            move || {
                left.send(()).unwrap();
            },
        )
        .unwrap();
    windowless
        .recv_timeout(Duration::from_secs(2))
        .expect("a failed close with no window left kept the process alive with nothing on screen");
    // The bounded exit runs through ExitRequested, which must not be held by
    // a close that is no longer in progress.
    assert!(!owner.has_started());
    assert!(!owner.is_complete());
}

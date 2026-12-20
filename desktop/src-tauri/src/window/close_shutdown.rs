//! Ordinary Close: hide before waiting, preserve the live event loop until durable cleanup completes.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

/// The end of an ordinary Close, once the durable barrier has passed: every owned
/// resource is stopped, the journal acknowledged and the file log flushed.
///
/// Measured on the reference system, 22 Nov 2026: the log said "studio close durable
/// cleanup complete" 13 s after the close, and the hidden process was still alive
/// nine minutes later, so the installer could not replace it (three times that
/// day). `ExitProcess` runs every loaded DLL's detach (WebView2, COM) and the
/// app's `exit` raced a second `exit` on the event loop; either can stop there.
/// Nothing is left to save, so the process ends outright, once.
pub fn end_process_after_durable_close(code: u32) -> ! {
    super::reopen_after_close::spawn_if_requested();
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        // SAFETY: the pseudo-handle of the calling process needs no close.
        unsafe { TerminateProcess(GetCurrentProcess(), code) };
    }
    std::process::exit(code as i32)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestOutcome {
    Held,
    Started,
    AlreadyStarted,
}

#[derive(Default)]
struct Progress {
    started: AtomicBool,
    complete: AtomicBool,
}

#[derive(Clone, Default)]
pub struct CloseShutdown {
    progress: Arc<Progress>,
}

impl CloseShutdown {
    pub fn has_started(&self) -> bool {
        self.progress.started.load(Ordering::Acquire)
    }
    pub fn is_complete(&self) -> bool {
        self.progress.complete.load(Ordering::Acquire)
    }

    pub fn request_close(
        &self,
        hide: impl FnOnce() -> Result<(), String>,
        hold: impl FnOnce() -> bool,
        cleanup: impl FnOnce() -> Result<(), String> + Send + 'static,
        exit: impl FnOnce() + Send + 'static,
        failed: impl FnOnce() -> bool + Send + 'static,
        windowless: impl FnOnce() + Send + 'static,
    ) -> Result<RequestOutcome, String> {
        // The original request (including census/preferences/update waits)
        // is timed from here, not from the later renderer `quit` answer.
        // The live hidden WebView can finish those writes and still show
        // the existing confirmation if Running is busy or unknown.
        hide()?;
        if self.has_started() {
            return Ok(RequestOutcome::AlreadyStarted);
        }
        if hold() {
            return Ok(RequestOutcome::Held);
        }
        if self
            .progress
            .started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Ok(RequestOutcome::AlreadyStarted);
        }
        let progress = self.progress.clone();
        // The event loop and WebView remain alive until the durable barrier
        // and child cleanup complete. No ordinary-close timeout may release
        // the process while an admitted write is still awaiting ACK.
        if let Err(error) = std::thread::Builder::new()
            .name("codevalanche-close".into())
            .spawn(move || {
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(cleanup));
                if matches!(outcome, Ok(Ok(()))) {
                    progress.complete.store(true, Ordering::Release);
                    exit();
                } else {
                    progress.started.store(false, Ordering::Release);
                    // `failed` restores the window so the person can close
                    // again. When there is no window left to restore (the
                    // Studio was destroyed, and the last-window ExitRequested
                    // was prevented while this worker ran), nobody can ever
                    // close again: a retained process would live forever with
                    // nothing on screen. Hand it to the bounded exit instead.
                    if !failed() {
                        windowless();
                    }
                }
            })
        {
            self.progress.started.store(false, Ordering::Release);
            return Err(format!("close_worker_spawn_failed:{error}"));
        }
        Ok(RequestOutcome::Started)
    }
}

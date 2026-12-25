//! Being told that a child process ended, instead of asking for it over and over.
use std::{io, process::Child, thread};

/// Runs `then` when `child` has exited, at once if it already has. The thread
/// ends with it and leaves the exit itself for the child's owner to collect.
#[cfg(windows)]
pub fn on_exit(child: &Child, then: impl FnOnce() + Send + 'static) -> io::Result<thread::JoinHandle<()>> {
    use std::os::windows::io::{AsHandle, AsRawHandle};
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
    // Its own handle: the owner may close the child's while this still waits.
    let exited = child.as_handle().try_clone_to_owned()?;
    thread::Builder::new().name("child-exit".into()).spawn(move || {
        // SAFETY: this thread owns the handle until the wait has returned.
        unsafe { WaitForSingleObject(exited.as_raw_handle(), INFINITE) };
        then();
    })
}

#[cfg(not(windows))]
pub fn on_exit(child: &Child, then: impl FnOnce() + Send + 'static) -> io::Result<thread::JoinHandle<()>> {
    use rustix::process::{waitid, Pid, WaitId, WaitIdOptions};
    let pid = Pid::from_child(child);
    thread::Builder::new().name("child-exit".into()).spawn(move || {
        // NOWAIT leaves the exit for the owner; a child it already collected
        // answers with an error, which ends the wait as well.
        let _ = rustix::io::retry_on_intr(|| waitid(WaitId::Pid(pid), WaitIdOptions::EXITED | WaitIdOptions::NOWAIT));
        then();
    })
}

//! Lock an already opened synchronous file. The store controls the opening
//! policy, the timeout error and its non-Windows implementation.
use super::{Duration, File, FileLock, Instant};

impl FileLock {
    pub(super) fn acquire_opened<E>(
        file: File,
        timeout: Duration,
        timed_out: impl FnOnce() -> E,
    ) -> Result<Self, E> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
        };
        use windows_sys::Win32::System::IO::OVERLAPPED;

        let started = Instant::now();
        loop {
            let mut overlapped: OVERLAPPED = OVERLAPPED::default();
            // SAFETY: File owns a live synchronous handle. OVERLAPPED is
            // initialized with offset zero and remains writable for the call;
            // FAIL_IMMEDIATELY prevents a pending operation retaining it.
            let locked = unsafe {
                LockFileEx(
                    file.as_raw_handle(),
                    LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                    0,
                    u32::MAX,
                    u32::MAX,
                    &mut overlapped,
                )
            };
            if locked != 0 {
                return Ok(Self { file });
            }
            if started.elapsed() >= timeout {
                return Err(timed_out());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
        use windows_sys::Win32::System::IO::OVERLAPPED;

        let mut overlapped: OVERLAPPED = OVERLAPPED::default();
        // SAFETY: this File still owns the successfully locked synchronous
        // handle. The initialized OVERLAPPED names the same offset-zero range
        // and remains writable until UnlockFileEx returns.
        unsafe {
            UnlockFileEx(
                self.file.as_raw_handle(),
                0,
                u32::MAX,
                u32::MAX,
                &mut overlapped,
            );
        }
    }
}

#[cfg(test)]
#[test]
fn competing_handle_is_refused_until_the_guard_drops() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;

    let path = std::env::temp_dir().join(format!(
        "store-lock-{}-{:?}.tmp", std::process::id(), std::thread::current().id()
    ));
    let first = File::options().create_new(true).read(true).write(true)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE).open(&path).unwrap();
    let open = || File::options().read(true).write(true).open(&path).unwrap();
    let held = FileLock::acquire_opened(first, Duration::ZERO, || ()).unwrap();
    let next = open();
    assert!(matches!(
        FileLock::acquire_opened(open(), Duration::ZERO, || "timeout"),
        Err("timeout")
    ));
    drop(held);
    assert!(FileLock::acquire_opened(next, Duration::ZERO, || ()).is_ok());
}

//! Read-only process liveness; unreadable processes remain unknown.
#[cfg(windows)]
pub fn process_alive(pid: u32) -> Option<bool> {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }
    if pid == 0 { return Some(false); }
    // SAFETY: OpenProcess takes scalar arguments only. SYNCHRONIZE permits the wait,
    // and a returned handle is either null or owned by this call site.
    let handle = unsafe { OpenProcess(0x0010_0000, 0, pid) };
    if handle.is_null() {
        // INVALID_PARAMETER proves that this PID no longer exists. Access denial
        // or any other uncertainty must keep the owner alive conservatively.
        // SAFETY: GetLastError has no pointer arguments and reads this thread's error.
        return (unsafe { GetLastError() } == 87).then_some(false);
    }
    // SAFETY: OpenProcess returned a non-null handle with SYNCHRONIZE and it is still open.
    let wait = unsafe { WaitForSingleObject(handle, 0) };
    // SAFETY: This is the one close of the handle acquired above, after the wait returns.
    unsafe { CloseHandle(handle) };
    match wait { 0 => Some(false), 258 => Some(true), _ => None }
}

/// The birth stamp of the process with this number, or `None` when it cannot be read.
#[cfg(windows)]
pub fn birth(pid: u32) -> Option<u64> {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    if pid == 0 { return None; }
    // SAFETY: OpenProcess takes scalar arguments only (PROCESS_QUERY_LIMITED_INFORMATION), and a
    // returned handle is either null or owned by this call site.
    let handle = unsafe { OpenProcess(0x1000, 0, pid) };
    if handle.is_null() { return None; }
    let stamp = crate::birth_from_handle(handle);
    // SAFETY: This is the one close of the handle acquired above, after it was read.
    unsafe { CloseHandle(handle) };
    stamp.ok()?.parse().ok()
}

//! Locate the initial thread of our own CREATE_SUSPENDED child. Stable Rust
//! keeps that handle private. A thread-only snapshot of this process avoids
//! walking every thread on the desktop for each short-lived Git or CLI probe.
use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::Child,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS},
    System::{
        Diagnostics::ProcessSnapshotting::{
            PssCaptureSnapshot, PssFreeSnapshot, PssWalkMarkerCreate, PssWalkMarkerFree,
            PssWalkSnapshot, HPSS, HPSSWALK, PSS_CAPTURE_THREADS, PSS_THREAD_ENTRY,
            PSS_WALK_THREADS,
        },
        Threading::{
            GetCurrentProcess, GetProcessIdOfThread, OpenThread, ResumeThread,
            THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
        },
    },
};

struct Snapshot(HPSS);
impl Drop for Snapshot {
    fn drop(&mut self) {
        // SAFETY: the snapshot is local to this process and owned only here.
        unsafe { PssFreeSnapshot(GetCurrentProcess(), self.0) };
    }
}

struct Marker(HPSSWALK);
impl Drop for Marker {
    fn drop(&mut self) {
        // SAFETY: the marker was created successfully and is no longer in use.
        unsafe { PssWalkMarkerFree(self.0) };
    }
}

fn single_thread(child: &Child) -> Option<u32> {
    let mut snapshot = null_mut();
    // SAFETY: Child owns the process handle throughout. Only thread metadata
    // is requested. No address-space clone, handles or contexts are captured.
    if unsafe { PssCaptureSnapshot(child.as_raw_handle(), PSS_CAPTURE_THREADS, 0, &mut snapshot) }
        != ERROR_SUCCESS
    {
        return None;
    }
    let snapshot = Snapshot(snapshot);
    let mut marker = null_mut();
    // SAFETY: default allocator and a writable output slot.
    if unsafe { PssWalkMarkerCreate(null(), &mut marker) } != ERROR_SUCCESS {
        return None;
    }
    let marker = Marker(marker);
    let next = |entry: &mut PSS_THREAD_ENTRY| {
        // SAFETY: both handles are live, and the buffer matches the walk class.
        unsafe {
            PssWalkSnapshot(
                snapshot.0,
                PSS_WALK_THREADS,
                marker.0,
                std::ptr::from_mut(entry).cast(),
                std::mem::size_of::<PSS_THREAD_ENTRY>() as u32,
            )
        }
    };
    let mut entry = PSS_THREAD_ENTRY::default();
    if next(&mut entry) != ERROR_SUCCESS || entry.ProcessId != child.id() || entry.ThreadId == 0 {
        return None;
    }
    let id = entry.ThreadId;
    (next(&mut entry) == ERROR_NO_MORE_ITEMS).then_some(id)
}

/// None is safe to retry with ToolHelp. Once an ID has been selected,
/// any ownership or resume failure is terminal. Never resume twice.
pub(crate) fn try_resume(child: &Child) -> Option<io::Result<()>> {
    #[cfg(test)]
    if crate::lookup_tests::FALLBACK.with(|f| f.get()) {
        return None;
    }
    let id = single_thread(child)?;
    // SAFETY: scalar inputs. Take ownership only after checking for failure.
    let raw = unsafe {
        OpenThread(
            THREAD_QUERY_LIMITED_INFORMATION | THREAD_SUSPEND_RESUME,
            0,
            id,
        )
    };
    if raw.is_null() {
        return Some(Err(io::Error::last_os_error()));
    }
    // SAFETY: OpenThread returned this new handle, owned until this call ends.
    let thread = unsafe { OwnedHandle::from_raw_handle(raw) };
    // SAFETY: the live thread handle has query rights. A recycled ID cannot
    // authorize resuming a thread belonging to another process.
    if unsafe { GetProcessIdOfThread(thread.as_raw_handle()) } != child.id() {
        return Some(Err(io::Error::other(
            "suspended child thread owner changed",
        )));
    }
    // SAFETY: the same verified handle has THREAD_SUSPEND_RESUME.
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        return Some(Err(io::Error::last_os_error()));
    }
    Some(Ok(()))
}

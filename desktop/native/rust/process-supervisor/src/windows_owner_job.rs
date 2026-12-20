//! P13 (execuție 36): every child started through the common Windows launcher
//! gets its own kill-on-close Job before its first instruction runs. The
//! launching process keeps the Job handle for as long as the tree lives, so:
//! - Stop ends the whole tree, also a grandchild whose parent already left
//!   (`taskkill /T` follows parent ids and cannot see it);
//! - when the owner exits or crashes, the kernel closes the handle and ends
//!   every process still in the Job.
//! The Job nests inside a Job the owner may already run in (Windows 8+).

use std::{
    io,
    os::windows::{
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    process::{Child, Command},
    sync::Mutex,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32},
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{
            GetProcessIdOfThread, OpenThread, ResumeThread, CREATE_SUSPENDED, THREAD_QUERY_LIMITED_INFORMATION,
            THREAD_SUSPEND_RESUME,
        },
    },
};

/// (root pid, Job) of every tree this process launched that may still run.
static OWNED: Mutex<Vec<(u32, OwnedHandle)>> = Mutex::new(Vec::new());

struct Snapshot(HANDLE);
impl Drop for Snapshot {
    fn drop(&mut self) {
        // SAFETY: the RAII wrapper exclusively owns the validated handle.
        unsafe { CloseHandle(self.0) };
    }
}

fn kill_on_close_job() -> Option<OwnedHandle> {
    // SAFETY: null name and security attributes: a private, non-inheritable Job.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: CreateJobObjectW returned a live handle owned from here on.
    let job = unsafe { OwnedHandle::from_raw_handle(raw.cast()) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: initialized record of the matching class and size, live Job.
    let set = unsafe {
        SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            std::ptr::addr_of!(limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    };
    (set != 0).then_some(job)
}

fn active_processes(job: &OwnedHandle) -> Option<u32> {
    let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    // SAFETY: live Job handle, record of the matching class and size.
    let ok = unsafe {
        QueryInformationJobObject(
            job.as_raw_handle() as HANDLE,
            JobObjectBasicAccountingInformation,
            std::ptr::addr_of_mut!(info).cast(),
            std::mem::size_of_val(&info) as u32,
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(info.ActiveProcesses)
}

/// Resumes every thread of a suspended child (only its first one exists).
fn resume(pid: u32) -> io::Result<()> {
    #[cfg(test)]
    crate::lookup_tests::SCANS.with(|n| n.set(n.get() + 1));
    // SAFETY: scalar arguments; the handle is owned by `Snapshot`.
    let snapshot = Snapshot(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) });
    if snapshot.0 == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let mut entry = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
    let mut resumed = 0;
    // SAFETY: live snapshot, correctly sized entry.
    let mut more = unsafe { Thread32First(snapshot.0, &mut entry) } != 0;
    while more {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: scalar arguments; the handle is owned by `Snapshot`.
            let thread = Snapshot(unsafe {
                OpenThread(THREAD_QUERY_LIMITED_INFORMATION | THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID)
            });
            // SAFETY: live handle with query rights; a reused id is never resumed.
            if thread.0.is_null() || unsafe { GetProcessIdOfThread(thread.0) } != pid {
                return Err(io::Error::other("the suspended child's thread could not be opened"));
            }
            // SAFETY: the thread belongs to the suspended owned child.
            if unsafe { ResumeThread(thread.0) } == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            resumed += 1;
        }
        // SAFETY: as above.
        more = unsafe { Thread32Next(snapshot.0, &mut entry) } != 0;
    }
    if resumed == 0 {
        return Err(io::Error::other("the suspended child has no thread"));
    }
    Ok(())
}

/// Starts `command` (its flags already set) inside a new kill-on-close Job.
/// If Windows refuses a Job, the child starts as before: the app keeps working.
pub(crate) fn spawn_owned(command: &mut Command, flags: u32) -> io::Result<Child> {
    let Some(job) = kill_on_close_job() else {
        return command.creation_flags(flags).spawn();
    };
    let mut child = command.creation_flags(flags | CREATE_SUSPENDED).spawn()?;
    // SAFETY: the child is still suspended; both handles are live.
    let assigned = unsafe { AssignProcessToJobObject(job.as_raw_handle() as HANDLE, child.as_raw_handle() as HANDLE) } != 0;
    let result = crate::windows_child_thread::try_resume(&child).unwrap_or_else(|| resume(child.id()));
    if let Err(error) = result {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    if assigned {
        let mut owned = OWNED.lock().unwrap_or_else(|e| e.into_inner());
        // Trees that ended need their Job no more.
        owned.retain(|(_, job)| active_processes(job) != Some(0));
        owned.push((child.id(), job));
    }
    Ok(child)
}

/// Ends every process of the tree started as `pid`. False when this process
/// holds no Job for it.
pub(crate) fn terminate_owned(pid: u32) -> bool {
    let mut owned = OWNED.lock().unwrap_or_else(|e| e.into_inner());
    let Some(index) = owned.iter().rposition(|(root, _)| *root == pid) else { return false };
    let (_, job) = owned.swap_remove(index);
    // SAFETY: live Job handle owned by this registry.
    unsafe { TerminateJobObject(job.as_raw_handle() as HANDLE, 1) };
    true
}

use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeError {
    Unsupported,
    Containment,
    Spawn,
    Io,
    TimedOut,
    Cancelled,
    OutputLimit,
}

#[derive(Debug)]
pub struct ProbeOutput {
    pub success: bool,
    pub stdout: Vec<u8>,
}

/// Owns the exact child's platform lifetime; the deadline includes pipe settlement.
/// Windows uses a kill-on-close job. POSIX uses a dedicated process group,
/// cleaned on every return; this does not confine descendants that call setsid.
/// No reader threads are created, and no process is identified by a global name.
pub fn run(
    command: &mut Command,
    timeout: Duration,
    max_output: usize,
    cancel: &AtomicBool,
) -> Result<ProbeOutput, ProbeError> {
    crate::platform::run_probe(command, timeout, max_output, cancel)
}

#[cfg(windows)]
pub(crate) mod windows {
    use super::*;
    use std::io::Read;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Stdio};
    use std::sync::atomic::Ordering;
    use std::time::Instant;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_BROKEN_PIPE, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
        JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;
    use windows_sys::Win32::System::Threading::{
        GetProcessIdOfThread, OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
    };

    pub(crate) struct OwnedHandle(HANDLE);
    // SAFETY: A Windows job handle is process-wide, uniquely owned and may be
    // moved between threads. Moving it never duplicates or concurrently closes it.
    unsafe impl Send for OwnedHandle {}
    impl OwnedHandle {
        pub(crate) fn raw(&self) -> HANDLE { self.0 }
        fn new(handle: HANDLE) -> Result<Self, ProbeError> {
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                Err(ProbeError::Containment)
            } else {
                Ok(Self(handle))
            }
        }
    }
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            // SAFETY: OwnedHandle only constructs from a valid, uniquely owned kernel handle; Drop closes it exactly once.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    pub(crate) fn job() -> Result<OwnedHandle, ProbeError> {
        let job =
            // SAFETY: Null security/name pointers request an unnamed non-inheritable job; OwnedHandle validates and owns the result.
            OwnedHandle::new(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) })?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: The owned job and initialized aligned limits record remain live; the supplied length is exactly the record size.
        if unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast(),
                u32::try_from(std::mem::size_of_val(&limits)).map_err(|_| ProbeError::Containment)?,
            )
        } == 0
        {
            return Err(ProbeError::Containment);
        }
        Ok(job)
    }

    // std keeps the initial thread handle private on stable Rust. The child is
    // suspended and its process handle remains owned throughout this lookup.
    pub(crate) fn resume_owned_child(child: &Child) -> Result<(), ProbeError> {
        if let Some(result) = crate::windows_child_thread::try_resume(child) {
            return result.map_err(|_| ProbeError::Containment);
        }
        #[cfg(test)]
        crate::lookup_tests::SCANS.with(|n| n.set(n.get() + 1));
        // SAFETY: This scalar-only call returns a new snapshot handle which OwnedHandle validates and owns.
        let snapshot = OwnedHandle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) })?;
        let mut entry = THREADENTRY32::default();
        entry.dwSize = u32::try_from(std::mem::size_of_val(&entry)).map_err(|_| ProbeError::Containment)?;
        // SAFETY: The snapshot is owned; entry is an aligned writable THREADENTRY32 with dwSize initialized to its exact size.
        let mut found = unsafe { Thread32First(snapshot.0, &mut entry) } != 0;
        while found {
            if entry.th32OwnerProcessID == child.id() {
                // SAFETY: The thread ID and access flags are scalar inputs; the result is validated, owned, and its process owner checked below.
                let thread = OwnedHandle::new(unsafe {
                    OpenThread(
                        THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                        0,
                        entry.th32ThreadID,
                    )
                })?;
                // A handle-bound owner check prevents an unrelated/reused thread
                // from being resumed if the child exited during enumeration.
                // SAFETY: The owned thread handle has THREAD_QUERY_LIMITED_INFORMATION and remains alive during the query.
                if unsafe { GetProcessIdOfThread(thread.0) } != child.id() {
                    return Err(ProbeError::Containment);
                }
                // SAFETY: The owned handle has THREAD_SUSPEND_RESUME and was checked to belong to the still-owned suspended child.
                if unsafe { ResumeThread(thread.0) } == u32::MAX {
                    return Err(ProbeError::Containment);
                }
                return Ok(());
            }
            // SAFETY: The owned snapshot remains live; entry is the same fully sized writable record used by Thread32First.
            found = unsafe { Thread32Next(snapshot.0, &mut entry) } != 0;
        }
        Err(ProbeError::Containment)
    }

    pub fn run(
        command: &mut Command,
        timeout: Duration,
        max_output: usize,
        cancel: &AtomicBool,
    ) -> Result<ProbeOutput, ProbeError> {
        let deadline = Instant::now()
            .checked_add(timeout)
            .ok_or(ProbeError::TimedOut)?;
        if cancel.load(Ordering::Acquire) {
            return Err(ProbeError::Cancelled);
        }
        let job = job()?;
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let mut child = command.spawn().map_err(|_| ProbeError::Spawn)?;
        let handle = child.as_raw_handle() as HANDLE;
        let mut in_job = 0;
        // SAFETY: The owned job and Child process handle remain live; the child was created suspended and has not yet run.
        if unsafe { AssignProcessToJobObject(job.0, handle) } == 0
            // SAFETY: Both owned handles remain live and in_job is a writable BOOL output.
            || unsafe { IsProcessInJob(handle, job.0, &mut in_job) } == 0
            || in_job == 0
        {
            let _ = child.kill();
            return Err(ProbeError::Containment);
        }
        if let Err(error) = resume_owned_child(&child) {
            // KILL_ON_JOB_CLOSE also owns a suspended child on every refusal.
            drop(job);
            return Err(error);
        }
        let mut stdout = child.stdout.take().ok_or(ProbeError::Io)?;
        let mut bytes = Vec::new();
        let mut pipe_closed = false;
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(ProbeError::Cancelled);
            }
            if Instant::now() >= deadline {
                return Err(ProbeError::TimedOut);
            }
            if !pipe_closed {
                let mut available = 0;
                // SAFETY: stdout owns the pipe handle; optional byte outputs are null with zero size and available is a writable DWORD.
                let peek = unsafe {
                    PeekNamedPipe(
                        stdout.as_raw_handle() as HANDLE,
                        std::ptr::null_mut(),
                        0,
                        std::ptr::null_mut(),
                        &mut available,
                        std::ptr::null_mut(),
                    )
                };
                if peek == 0 {
                    // SAFETY: Reading the thread-local error code has no pointer/handle preconditions and immediately follows the failed peek.
                    if unsafe { GetLastError() } == ERROR_BROKEN_PIPE {
                        pipe_closed = true;
                    } else {
                        return Err(ProbeError::Io);
                    }
                } else if available > 0 {
                    if bytes.len() >= max_output {
                        return Err(ProbeError::OutputLimit);
                    }
                    let mut buffer = [0u8; 4096];
                    let count = (available as usize)
                        .min(buffer.len())
                        .min(max_output - bytes.len());
                    // This is the only reader and Peek established that these
                    // bytes exist. A descendant holding an EMPTY pipe never blocks us.
                    let read = stdout
                        .read(buffer.get_mut(..count).ok_or(ProbeError::Io)?)
                        .map_err(|_| ProbeError::Io)?;
                    if read == 0 {
                        pipe_closed = true;
                    } else {
                        bytes.extend_from_slice(buffer.get(..read).ok_or(ProbeError::Io)?);
                    }
                }
            }
            if let Some(status) = child.try_wait().map_err(|_| ProbeError::Io)? {
                if pipe_closed {
                    return Ok(ProbeOutput {
                        success: status.success(),
                        stdout: bytes,
                    });
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        // Every return drops the job: no descendant or reader survives its owner.
    }
}

//! Running a child process with a deadline, a bounded stderr tail and host containment.

use super::*;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ProcessRunError {
    Spawn,
    Containment,
    IdentityChanged,
    Output,
    NonZeroExit(i32),
    Wait,
    Timeout,
}

/// What a step left behind for diagnosis: its exit code, and the last bytes it
/// wrote to stderr. Only a caller that asks for it gets a piped stderr.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct ProcessTrace {
    pub(super) exit_code: Option<i32>,
    pub(super) stderr_tail: Vec<u8>,
}

/// Drains a child's stderr on its own thread, keeping only the newest
/// `MAX_STDERR_CAPTURE_BYTES`. An updater can write many progress
/// lines there, and an undrained pipe would stall the step it is meant to explain.
fn drain_stderr_tail(mut stderr: std::process::ChildStderr) -> std::sync::mpsc::Receiver<Vec<u8>> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut tail = Vec::new();
        let mut buffer = [0u8; 4096];
        while let Ok(read) = stderr.read(&mut buffer) {
            if read == 0 {
                break;
            }
            tail.extend_from_slice(&buffer[..read]);
            if tail.len() > MAX_STDERR_CAPTURE_BYTES {
                let excess = tail.len() - MAX_STDERR_CAPTURE_BYTES;
                tail.drain(..excess);
            }
        }
        let _ = sender.send(tail);
    });
    receiver
}

fn record_trace(
    trace: Option<&mut ProcessTrace>,
    exit_code: Option<i32>,
    stderr: Option<std::sync::mpsc::Receiver<Vec<u8>>>,
) {
    if let Some(trace) = trace {
        trace.exit_code = exit_code;
        trace.stderr_tail = stderr
            .and_then(|receiver| receiver.recv_timeout(STDERR_DRAIN_GRACE).ok())
            .unwrap_or_default();
    }
}

pub(super) fn run_bounded_process(
    command: &mut Command,
    deadline: Instant,
    capture_stdout_bytes: Option<usize>,
    spawn_locks: VerifiedFileLocks,
    exit_locks: VerifiedFileLocks,
    host_containment: &HostProcessContainment,
    mut trace: Option<&mut ProcessTrace>,
) -> Result<Vec<u8>, ProcessRunError> {
    if Instant::now() >= deadline {
        return Err(ProcessRunError::Timeout);
    }
    spawn_locks
        .revalidate()
        .map_err(|_| ProcessRunError::IdentityChanged)?;
    command.stdin(Stdio::null());
    if trace.is_some() {
        command.stderr(Stdio::piped());
    } else {
        command.stderr(Stdio::null());
    }
    if capture_stdout_bytes.is_some() {
        command.stdout(Stdio::piped());
    } else {
        command.stdout(Stdio::null());
    }
    // No console window: the app is a window program, and a console program it
    // starts without this flag opens a visible console (check of 1.1.57).
    // Off Windows the child leads a group of its own, which is how all of it is ended.
    codevalanche_platform::launch::prepare_background_group(command);
    let mut child = command.spawn().map_err(|_| ProcessRunError::Spawn)?;
    if host_containment.verify_child(&child).is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(ProcessRunError::Containment);
    }
    drop(spawn_locks);
    let stderr_reader = child.stderr.take().map(drain_stderr_tail);
    let output_reader = capture_stdout_bytes.and_then(|limit| {
        child.stdout.take().map(|mut stdout| {
            let (sender, receiver) = std::sync::mpsc::sync_channel(1);
            thread::spawn(move || {
                let result = (|| -> Result<Vec<u8>, ProcessRunError> {
                    let mut captured = Vec::new();
                    let mut buffer = [0u8; 4096];
                    loop {
                        let read = stdout
                            .read(&mut buffer)
                            .map_err(|_| ProcessRunError::Output)?;
                        if read == 0 {
                            break;
                        }
                        if captured.len() <= limit {
                            let remaining = limit.saturating_add(1).saturating_sub(captured.len());
                            captured.extend_from_slice(&buffer[..read.min(remaining)]);
                        }
                    }
                    if captured.len() > limit {
                        Err(ProcessRunError::Output)
                    } else {
                        Ok(captured)
                    }
                })();
                let _ = sender.send(result);
            });
            receiver
        })
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let contained = host_containment.terminate_descendants(&child);
                record_trace(trace.take(), status.code(), stderr_reader);
                contained.map_err(|_| ProcessRunError::Containment)?;
                let output = match output_reader {
                    Some(reader) => receive_process_output(reader, deadline)?,
                    None => Vec::new(),
                };
                exit_locks
                    .revalidate()
                    .map_err(|_| ProcessRunError::IdentityChanged)?;
                return if status.success() {
                    Ok(output)
                } else {
                    Err(ProcessRunError::NonZeroExit(status.code().unwrap_or(-1)))
                };
            }
            Ok(None) if Instant::now() < deadline => thread::sleep(PROCESS_POLL_INTERVAL),
            Ok(None) => {
                let _ = host_containment.terminate_descendants(&child);
                let _ = child.kill();
                let _ = child.wait();
                record_trace(trace.take(), None, stderr_reader);
                let _ = exit_locks.revalidate();
                return Err(ProcessRunError::Timeout);
            }
            Err(_) => {
                let _ = host_containment.terminate_descendants(&child);
                let _ = child.kill();
                let _ = child.wait();
                record_trace(trace.take(), None, stderr_reader);
                let _ = exit_locks.revalidate();
                return Err(ProcessRunError::Wait);
            }
        }
    }
}

fn receive_process_output(
    receiver: std::sync::mpsc::Receiver<Result<Vec<u8>, ProcessRunError>>,
    deadline: Instant,
) -> Result<Vec<u8>, ProcessRunError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(ProcessRunError::Timeout);
    }
    receiver
        .recv_timeout(remaining)
        .map_err(|_| ProcessRunError::Timeout)?
}

#[cfg(windows)]
#[derive(Debug)]
pub(super) struct HostProcessContainment {
    job: windows_sys::Win32::Foundation::HANDLE,
    current_pid: u32,
}

#[cfg(windows)]
impl HostProcessContainment {
    pub(super) fn assign_current() -> Result<Self, String> {
        Self::assign_current_with(|job| unsafe {
            windows_sys::Win32::System::JobObjects::AssignProcessToJobObject(
                job,
                windows_sys::Win32::System::Threading::GetCurrentProcess(),
            ) != 0
        })
    }

    pub(super) fn assign_current_with(
        assign: impl FnOnce(windows_sys::Win32::Foundation::HANDLE) -> bool,
    ) -> Result<Self, String> {
        use std::ffi::c_void;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err("cli_update_host_job_create_failed".to_string());
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast::<c_void>(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } != 0;
        if !configured || !assign(job) {
            unsafe { windows_sys::Win32::Foundation::CloseHandle(job) };
            return Err("cli_update_host_job_assignment_failed".to_string());
        }
        let containment = Self {
            job,
            current_pid: unsafe { windows_sys::Win32::System::Threading::GetCurrentProcessId() },
        };
        containment.verify_current()?;
        Ok(containment)
    }

    fn verify_current(&self) -> Result<(), String> {
        let mut assigned = 0;
        let ok = unsafe {
            windows_sys::Win32::System::JobObjects::IsProcessInJob(
                windows_sys::Win32::System::Threading::GetCurrentProcess(),
                self.job,
                &mut assigned,
            )
        };
        if ok == 0 || assigned == 0 {
            Err("cli_update_host_job_assignment_failed".to_string())
        } else {
            Ok(())
        }
    }

    fn verify_child(&self, child: &std::process::Child) -> Result<(), ()> {
        use std::os::windows::io::AsRawHandle;
        let mut assigned = 0;
        let ok = unsafe {
            windows_sys::Win32::System::JobObjects::IsProcessInJob(
                child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
                self.job,
                &mut assigned,
            )
        };
        if ok == 0 || assigned == 0 {
            Err(())
        } else {
            Ok(())
        }
    }

    fn terminate_descendants(&self, _child: &std::process::Child) -> Result<(), ()> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicProcessIdList, QueryInformationJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, TerminateProcess, PROCESS_TERMINATE,
        };
        const CAPACITY: usize = 4096;
        for _ in 0..8 {
            let mut buffer = vec![
                0u8;
                std::mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>()
                    + CAPACITY * std::mem::size_of::<usize>()
            ];
            let list = buffer
                .as_mut_ptr()
                .cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
            let queried = unsafe {
                QueryInformationJobObject(
                    self.job,
                    JobObjectBasicProcessIdList,
                    buffer.as_mut_ptr().cast(),
                    buffer.len() as u32,
                    std::ptr::null_mut(),
                )
            };
            if queried == 0 {
                return Err(());
            }
            let count = unsafe { (*list).NumberOfProcessIdsInList as usize };
            if count > CAPACITY {
                return Err(());
            }
            let process_ids =
                unsafe { std::slice::from_raw_parts((*list).ProcessIdList.as_ptr(), count) };
            let descendants = process_ids
                .iter()
                .copied()
                .filter(|pid| *pid != self.current_pid as usize)
                .collect::<Vec<_>>();
            if descendants.is_empty() {
                return Ok(());
            }
            for pid in descendants {
                let process = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid as u32) };
                if !process.is_null() {
                    unsafe {
                        TerminateProcess(process, 1);
                        CloseHandle(process);
                    }
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        Err(())
    }
}

#[cfg(windows)]
impl Drop for HostProcessContainment {
    fn drop(&mut self) {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.job) };
    }
}

#[cfg(not(windows))]
#[derive(Debug)]
pub(super) struct HostProcessContainment;

#[cfg(not(windows))]
impl HostProcessContainment {
    pub(super) fn assign_current() -> Result<Self, String> {
        Ok(Self)
    }

    /// The child was started as the leader of its own process group.
    fn verify_child(&self, child: &std::process::Child) -> Result<(), ()> {
        group_of(child).map(|_| ())
    }

    /// Ends whatever is left of the child's group; a group already gone is the usual answer.
    fn terminate_descendants(&self, child: &std::process::Child) -> Result<(), ()> {
        let _ = rustix::process::kill_process_group(group_of(child)?, rustix::process::Signal::KILL);
        Ok(())
    }
}

#[cfg(not(windows))]
fn group_of(child: &std::process::Child) -> Result<rustix::process::Pid, ()> {
    i32::try_from(child.id())
        .ok()
        .and_then(rustix::process::Pid::from_raw)
        .ok_or(())
}

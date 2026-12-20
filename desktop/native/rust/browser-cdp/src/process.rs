use crate::{Error, Result};
use std::process::{Child, Command};

pub(crate) struct OwnedProcess {
    pub child: Child,
    confirmed_closed: bool,
    #[cfg(unix)]
    group_pinned: bool,
    #[cfg(windows)]
    job: Job,
}
impl OwnedProcess {
    pub fn spawn(command: &mut Command) -> Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::{io::AsRawHandle, process::CommandExt};
            use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
            let job = Job::new()?;
            command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
            let mut child = command.spawn()?;
            if let Err(e) = job.assign_and_resume(child.as_raw_handle() as _, child.id()) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
            Ok(Self {
                child,
                confirmed_closed: false,
                job,
            })
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
            Ok(Self {
                child: command.spawn()?,
                confirmed_closed: false,
                group_pinned: true,
            })
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = command;
            Err(Error::new("browser_platform_unsupported"))
        }
    }
    pub fn process_ids(&self) -> Vec<u32> {
        #[cfg(windows)]
        {
            self.job.process_ids()
        }
        #[cfg(not(windows))]
        {
            vec![self.child.id()]
        }
    }
    pub fn stop(&mut self) {
        if self.confirmed_closed {
            return;
        }
        #[cfg(unix)]
        if self.group_pinned {
            if self.signal_owned_group().is_ok() {
                // The unreaped leader may have joined another group. Target
                // the direct child as well before blocking in wait.
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
            self.group_pinned = false;
        }
        #[cfg(windows)]
        {
            self.job.terminate();
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
    /// Observe the leader without releasing the Unix PID that pins the PGID.
    pub fn leader_exited(&mut self) -> Result<bool> {
        #[cfg(not(unix))]
        return Ok(self.child.try_wait()?.is_some());
        #[cfg(unix)]
        {
            if !self.group_pinned {
                return Ok(true);
            }
            let pid = self.child.id() as libc::pid_t;
            let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            loop {
                // SAFETY: P_PID selects our direct child. WNOWAIT retains its
                // identity while the owned group still needs cleanup.
                let result = unsafe {
                    libc::waitid(libc::P_PID, pid as libc::id_t, info.as_mut_ptr(),
                        libc::WEXITED | libc::WNOHANG | libc::WNOWAIT)
                };
                if result == 0 {
                    return Ok(unsafe { info.assume_init().si_pid() } == pid);
                }
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                if error.raw_os_error() == Some(libc::ECHILD) {
                    self.group_pinned = false;
                }
                return Err(error.into());
            }
        }
    }
    #[cfg(unix)]
    fn signal_owned_group(&mut self) -> Result<()> {
        if self.group_pinned {
            self.leader_exited()?;
            // SAFETY: waitid left the original leader unreaped. Its PID pins
            // this dedicated group until our own reaping path releases it.
            unsafe { libc::kill(-(self.child.id() as i32), libc::SIGKILL) };
        }
        Ok(())
    }
    fn reap_if_exited(&mut self) -> Result<bool> {
        let result = self.child.try_wait();
        #[cfg(unix)]
        if matches!(&result, Ok(Some(_)))
            || result.as_ref().is_err_and(|error| error.raw_os_error() == Some(libc::ECHILD))
        {
            self.group_pinned = false;
        }
        Ok(result?.is_some())
    }
    /// A successful result means the owned process and its containment are empty.
    /// The caller retains this owner on failure and may retry confirmation.
    pub fn stop_confirmed(&mut self) -> Result<()> {
        if self.confirmed_closed {
            return Ok(());
        }
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        self.signal_owned_group()?;
        if !self.reap_if_exited()? {
            let _ = self.child.kill();
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            let root_closed = self.reap_if_exited()?;
            #[cfg(windows)]
            let containment_closed = self.job.active_process_count()? == 0;
            #[cfg(unix)]
            let containment_closed = unsafe {
                let result = libc::kill(-(self.child.id() as i32), 0);
                result == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            };
            #[cfg(not(any(windows, unix)))]
            let containment_closed = false;
            if root_closed && containment_closed {
                self.confirmed_closed = true;
                return Ok(());
            }
            if std::time::Instant::now() >= deadline {
                return Err(Error::new("browser_process_closure_unconfirmed"));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}
impl Drop for OwnedProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(windows)]
struct Job(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
unsafe impl Send for Job {}
#[cfg(windows)]
impl Job {
    fn active_process_count(&self) -> Result<u32> {
        use windows_sys::Win32::System::JobObjects::*;
        unsafe {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
            if QueryInformationJobObject(
                self.0,
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as _,
                std::mem::size_of_val(&info) as u32,
                std::ptr::null_mut(),
            ) == 0
            {
                return Err(Error::new("browser_process_closure_unconfirmed"));
            }
            Ok(info.ActiveProcesses)
        }
    }
    fn new() -> Result<Self> {
        unsafe {
            use windows_sys::Win32::System::JobObjects::*;
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(Error::new("browser_process_containment_failed"));
            }
            let job = Self(handle);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
            {
                return Err(Error::new("browser_process_containment_failed"));
            }
            Ok(job)
        }
    }
    fn assign_and_resume(
        &self,
        process: windows_sys::Win32::Foundation::HANDLE,
        pid: u32,
    ) -> Result<()> {
        unsafe {
            use windows_sys::Win32::{
                Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
                System::{
                    Diagnostics::ToolHelp::*, JobObjects::AssignProcessToJobObject, Threading::*,
                },
            };
            if AssignProcessToJobObject(self.0, process) == 0 {
                return Err(Error::new("browser_process_containment_failed"));
            }
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Err(Error::new("browser_process_containment_failed"));
            }
            let mut entry: THREADENTRY32 = std::mem::zeroed();
            entry.dwSize = std::mem::size_of_val(&entry) as u32;
            let mut found = false;
            let mut next = Thread32First(snapshot, &mut entry);
            while next != 0 {
                if entry.th32OwnerProcessID == pid {
                    let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                    if !thread.is_null() {
                        let result = ResumeThread(thread);
                        CloseHandle(thread);
                        if result != u32::MAX {
                            found = true;
                        }
                    }
                }
                next = Thread32Next(snapshot, &mut entry);
            }
            CloseHandle(snapshot);
            if found {
                Ok(())
            } else {
                Err(Error::new("browser_process_containment_failed"))
            }
        }
    }
    fn process_ids(&self) -> Vec<u32> {
        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicProcessIdList, QueryInformationJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST,
        };
        // Aligned storage for the variable-length ProcessIdList; no process
        // outside this browser's JobObject is inspected or terminated.
        let mut buffer = vec![0usize; 1026];
        unsafe {
            let ptr = buffer
                .as_mut_ptr()
                .cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
            if QueryInformationJobObject(
                self.0,
                JobObjectBasicProcessIdList,
                ptr.cast(),
                (buffer.len() * std::mem::size_of::<usize>()) as u32,
                std::ptr::null_mut(),
            ) == 0
            {
                return vec![];
            }
            let count = ((*ptr).NumberOfProcessIdsInList as usize).min(1024);
            let ids = std::slice::from_raw_parts(
                std::ptr::addr_of!((*ptr).ProcessIdList).cast::<usize>(),
                count,
            );
            ids.iter()
                .filter_map(|id| u32::try_from(*id).ok())
                .collect()
        }
    }
    fn terminate(&self) {
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1);
        }
    }
}
#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

pub fn process_is_alive(pid: u32) -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::*};
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit = 0;
        let alive = GetExitCodeProcess(handle, &mut exit) != 0 && exit == 259;
        CloseHandle(handle);
        alive
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, 0) == 0
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = pid;
        false
    }
}

#[cfg(all(test, windows))]
mod confirmed_close_tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    #[test]
    fn confirmed_close_waits_for_the_owned_root_and_child_job_members() {
        let mut command = Command::new("powershell.exe");
        command.args(["-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; Start-Process -WindowStyle Hidden -FilePath powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-Command','[Threading.ManualResetEvent]::new($false).WaitOne()'; [Console]::WriteLine('ready'); [Threading.ManualResetEvent]::new($false).WaitOne()"])
            .stdout(Stdio::piped()).stderr(Stdio::null());
        let mut process = OwnedProcess::spawn(&mut command).unwrap();
        let mut line = String::new();
        BufReader::new(process.child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line.trim(), "ready");
        assert!(process.job.active_process_count().unwrap() >= 2);
        process.stop_confirmed().unwrap();
        assert!(process.child.try_wait().unwrap().is_some());
        assert_eq!(process.job.active_process_count().unwrap(), 0);
        process.stop_confirmed().unwrap();
    }
}

#[cfg(all(test, unix))]
mod unix_close_tests {
    use super::*;
    use std::{
        io::Read,
        os::unix::process::ExitStatusExt,
        process::Stdio,
        sync::mpsc,
        thread,
        time::{Duration, Instant},
    };

    #[test]
    fn stop_reaps_a_leader_that_left_its_group() {
        const FIXTURE: &str = "CODEVALANCHE_BROWSER_CDP_GROUP_LEADER_FIXTURE";
        if std::env::var_os(FIXTURE).is_some() {
            // Join our own parent's existing group within the same session.
            let parent_group = unsafe { libc::getpgid(libc::getppid()) };
            assert!(parent_group > 0);
            assert_eq!(unsafe { libc::setpgid(0, parent_group) }, 0);
            let _ = std::io::stdin().read(&mut [0u8]).unwrap();
            return;
        }

        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "process::unix_close_tests::stop_reaps_a_leader_that_left_its_group"])
            .env(FIXTURE, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut process = OwnedProcess::spawn(&mut command).unwrap();
        let input = process.child.stdin.take().unwrap();
        let (stopped, stop_notice) = mpsc::channel();
        // Keep stdin open during stop. On regression, EOF still releases the
        // fixture so a blocking wait cannot hang the test suite.
        let watchdog = thread::spawn(move || {
            let timed_out = stop_notice.recv_timeout(Duration::from_secs(5)).is_err();
            drop(input);
            timed_out
        });
        let parent_group = unsafe { libc::getpgrp() };
        let deadline = Instant::now() + Duration::from_secs(3);
        let joined = loop {
            if unsafe { libc::getpgid(process.child.id() as libc::pid_t) } == parent_group {
                break true;
            }
            if Instant::now() >= deadline {
                break false;
            }
            thread::sleep(Duration::from_millis(10));
        };
        process.stop();
        let _ = stopped.send(());
        let timed_out = watchdog.join().unwrap();
        assert!(joined, "the fixture did not leave its original group");
        assert!(!timed_out, "stop waited for the fixture watchdog");
        assert_eq!(process.child.wait().unwrap().signal(), Some(libc::SIGKILL));
    }
}

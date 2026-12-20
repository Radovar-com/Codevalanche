//! Owned native control-host launch. Windows uses the retained kill-on-close
//! Job object; POSIX uses an owned process group and retains its root PID until
//! group cleanup. POSIX permits deliberate group/session escape and does not
//! provide Windows Job containment or parent-crash kill-on-close semantics.
#[cfg(windows)]
mod windows {
    use codevalanche_process_supervisor::windows_process::windows_command_prompt_for_alias;
    use std::{
        collections::BTreeMap,
        ffi::{OsStr, OsString},
        fs::File,
        io,
        mem::{size_of, zeroed},
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::ExitStatusExt,
        },
        process::{Command, ExitStatus},
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::*,
        Security::SECURITY_ATTRIBUTES,
        System::{JobObjects::*, Pipes::CreatePipe, Threading::*},
    };
    fn last() -> io::Error {
        io::Error::last_os_error()
    }
    fn check(ok: i32) -> io::Result<()> {
        if ok == 0 {
            Err(last())
        } else {
            Ok(())
        }
    }
    fn own(handle: HANDLE) -> io::Result<OwnedHandle> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            Err(last())
        } else {
            Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
        }
    }
    fn wide(text: &OsStr) -> io::Result<Vec<u16>> {
        let mut s: Vec<_> = text.encode_wide().collect();
        if s.contains(&0) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "embedded nul"));
        }
        s.push(0);
        Ok(s)
    }
    fn quote(text: &str) -> String {
        if !text.is_empty() && !text.chars().any(|c| c.is_whitespace() || c == '"') {
            return text.into();
        }
        let mut out = String::from("\"");
        let mut slashes = 0;
        for c in text.chars() {
            if c == '\\' {
                slashes += 1;
                continue;
            }
            if c == '"' {
                out.push_str(&"\\".repeat(slashes * 2 + 1));
                out.push('"')
            } else {
                out.push_str(&"\\".repeat(slashes));
                out.push(c)
            }
            slashes = 0
        }
        out.push_str(&"\\".repeat(slashes * 2));
        out.push('"');
        out
    }
    fn pipe() -> io::Result<(File, OwnedHandle)> {
        let mut read = null_mut();
        let mut write = null_mut();
        let attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 1,
        };
        unsafe { check(CreatePipe(&mut read, &mut write, &attrs, 0))? };
        let read = own(read)?;
        let write = own(write)?;
        unsafe {
            check(SetHandleInformation(
                read.as_raw_handle(),
                HANDLE_FLAG_INHERIT,
                0,
            ))?
        };
        Ok((File::from(read), write))
    }
    struct Attributes {
        storage: Vec<usize>,
        initialized: bool,
    }
    impl Attributes {
        fn new() -> io::Result<Self> {
            let mut bytes = 0;
            unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes) };
            let mut value = Self {
                storage: vec![0; bytes.div_ceil(size_of::<usize>())],
                initialized: false,
            };
            unsafe {
                check(InitializeProcThreadAttributeList(
                    value.get(),
                    2,
                    0,
                    &mut bytes,
                ))?
            };
            value.initialized = true;
            Ok(value)
        }
        fn get(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
            self.storage.as_mut_ptr().cast()
        }
        fn set<T>(&mut self, kind: usize, values: &[T]) -> io::Result<()> {
            unsafe {
                check(UpdateProcThreadAttribute(
                    self.get(),
                    0,
                    kind,
                    values.as_ptr().cast(),
                    std::mem::size_of_val(values),
                    null_mut(),
                    null(),
                ))
            }
        }
    }
    impl Drop for Attributes {
        fn drop(&mut self) {
            if self.initialized {
                unsafe { DeleteProcThreadAttributeList(self.get()) }
            }
        }
    }
    #[derive(Debug)]
    pub struct ContainmentJob {
        handle: OwnedHandle,
    }
    impl ContainmentJob {
        fn new() -> io::Result<Self> {
            let job = Self {
                handle: own(unsafe { CreateJobObjectW(null(), null()) })?,
            };
            let mut policy: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            policy.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            unsafe {
                check(SetInformationJobObject(
                    job.handle.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    &policy as *const _ as *const _,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ))?
            };
            job.verify_flags()?;
            Ok(job)
        }
        fn verify_flags(&self) -> io::Result<()> {
            let mut readback: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            unsafe {
                check(QueryInformationJobObject(
                    self.handle.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    &mut readback as *mut _ as *mut _,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                    null_mut(),
                ))?
            };
            let expected =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            if readback.BasicLimitInformation.LimitFlags != expected {
                return Err(io::Error::other("job_limit_flags_mismatch"));
            }
            Ok(())
        }
        fn verify_member(&self, child: &OwnedHandle, pid: u32) -> io::Result<()> {
            let mut member = 0;
            unsafe {
                check(IsProcessInJob(
                    child.as_raw_handle(),
                    self.handle.as_raw_handle(),
                    &mut member,
                ))?
            };
            if member == 0 {
                return Err(io::Error::other("child_job_membership_missing"));
            }
            let mut bytes = [0usize; 16];
            unsafe {
                check(QueryInformationJobObject(
                    self.handle.as_raw_handle(),
                    JobObjectBasicProcessIdList,
                    bytes.as_mut_ptr().cast(),
                    size_of::<[usize; 16]>() as u32,
                    null_mut(),
                ))?
            };
            let raw = bytes.as_ptr().cast::<u32>();
            let listed = unsafe { *raw.add(1) };
            let first = unsafe { *bytes.as_ptr().cast::<u8>().add(8).cast::<usize>() };
            if listed != 1 || first != pid as usize {
                return Err(io::Error::other("pre_resume_job_identity_mismatch"));
            }
            Ok(())
        }
    }
    pub struct Child {
        process: OwnedHandle,
        pid: u32,
        pub creation_file_time: u64,
        pub stdout: Option<File>,
        pub stderr: Option<File>,
    }
    impl Child {
        pub fn id(&self) -> u32 {
            self.pid
        }
        pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            let wait = unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) };
            if wait == WAIT_TIMEOUT {
                return Ok(None);
            }
            if wait != WAIT_OBJECT_0 {
                return Err(last());
            }
            let mut code = 0;
            unsafe { check(GetExitCodeProcess(self.process.as_raw_handle(), &mut code))? };
            Ok(Some(ExitStatus::from_raw(code)))
        }
        pub fn kill(&mut self) -> io::Result<()> {
            unsafe { check(TerminateProcess(self.process.as_raw_handle(), 1)) }
        }
        pub fn wait(&mut self) -> io::Result<ExitStatus> {
            if unsafe { WaitForSingleObject(self.process.as_raw_handle(), 10000) } != WAIT_OBJECT_0
            {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "owned_child_exit_timeout",
                ));
            }
            self.try_wait()?
                .ok_or_else(|| io::Error::other("owned_child_exit_missing"))
        }
    }
    pub type ChildStdout = File;
    /// Control-host commands intentionally inherit the control environment (the
    /// vendor separately receives its existing allowlist). Command overrides are
    /// applied exactly. This private caller never supplies env_clear commands.
    pub fn spawn(command: &Command) -> io::Result<(Child, ContainmentJob)> {
        let job = ContainmentJob::new()?;
        let (stdout, stdout_write) = pipe()?;
        let (stderr, stderr_write) = pipe()?;
        let input = File::open(r"\\.\NUL")?;
        unsafe {
            check(SetHandleInformation(
                input.as_raw_handle(),
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            ))?
        };
        let mut attrs = Attributes::new()?;
        let jobs = [job.handle.as_raw_handle()];
        attrs.set(0x2000D, &jobs)?;
        let handles = [
            input.as_raw_handle(),
            stdout_write.as_raw_handle(),
            stderr_write.as_raw_handle(),
        ];
        attrs.set(0x20002, &handles)?;
        let requested_program = command.get_program();
        let program = windows_command_prompt_for_alias(requested_program)?
            .map(std::path::PathBuf::into_os_string)
            .unwrap_or_else(|| requested_program.to_os_string());
        let mut line = quote(
            program
                .to_str()
                .ok_or_else(|| io::Error::other("program encoding"))?,
        );
        for arg in command.get_args() {
            line.push(' ');
            line.push_str(&quote(
                arg.to_str()
                    .ok_or_else(|| io::Error::other("argument encoding"))?,
            ))
        }
        let app = wide(&program)?;
        let mut line = wide(OsStr::new(&line))?;
        let mut env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
        for (k, v) in command.get_envs() {
            let normalized = k.to_string_lossy().to_uppercase();
            env.retain(|name, _| name.to_string_lossy().to_uppercase() != normalized);
            if let Some(v) = v {
                env.insert(k.into(), v.into());
            } else {
                env.remove(k);
            }
        }
        let mut environment = Vec::new();
        for (k, v) in env {
            let mut entry = k;
            entry.push("=");
            entry.push(v);
            environment.extend(wide(&entry)?)
        }
        environment.push(0);
        if environment.len() == 1 {
            environment.push(0)
        }
        let cwd = command
            .get_current_dir()
            .map(|p| wide(p.as_os_str()))
            .transpose()?;
        let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = handles[0];
        startup.StartupInfo.hStdOutput = handles[1];
        startup.StartupInfo.hStdError = handles[2];
        startup.lpAttributeList = attrs.get();
        let mut info: PROCESS_INFORMATION = unsafe { zeroed() };
        unsafe {
            check(CreateProcessW(
                app.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_NO_WINDOW,
                environment.as_ptr().cast(),
                cwd.as_ref().map_or(null(), |s| s.as_ptr()),
                &startup.StartupInfo,
                &mut info,
            ))?
        };
        let process = own(info.hProcess)?;
        let thread = own(info.hThread)?;
        // All errors below drop the job while the process is still suspended.
        job.verify_flags()?;
        job.verify_member(&process, info.dwProcessId)?;
        let mut created: FILETIME = unsafe { zeroed() };
        let mut exited = created;
        let mut kernel = created;
        let mut user = created;
        unsafe {
            check(GetProcessTimes(
                process.as_raw_handle(),
                &mut created,
                &mut exited,
                &mut kernel,
                &mut user,
            ))?
        };
        let creation_file_time =
            ((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64;
        let mut image = vec![0u16; 32768];
        let mut image_size = image.len() as u32;
        unsafe {
            check(QueryFullProcessImageNameW(
                process.as_raw_handle(),
                0,
                image.as_mut_ptr(),
                &mut image_size,
            ))?
        };
        let image = String::from_utf16(&image[..image_size as usize])
            .map_err(|_| io::Error::other("process_image_encoding"))?;
        if creation_file_time == 0
            || std::fs::canonicalize(image)? != std::fs::canonicalize(&program)?
        {
            return Err(io::Error::other("pre_resume_process_identity_mismatch"));
        }
        if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
            return Err(last());
        }
        Ok((
            Child {
                process,
                pid: info.dwProcessId,
                creation_file_time,
                stdout: Some(stdout),
                stderr: Some(stderr),
            },
            job,
        ))
    }
}
#[cfg(windows)]
pub use windows::{spawn, Child, ChildStdout, ContainmentJob};
#[cfg(not(windows))]
#[path = "platform/contained_spawn.rs"]
mod portable;
#[cfg(not(windows))]
pub use portable::{spawn, Child, ChildStdout, ContainmentJob};

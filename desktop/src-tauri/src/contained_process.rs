use std::collections::BTreeMap;
use std::path::Path;

use thiserror::Error;
#[cfg(unix)]
#[path = "contained_process_guardian.rs"]
mod guardian;
#[cfg(all(test, target_os = "linux"))]
#[path = "contained_process_guardian_tests.rs"]
mod guardian_tests;

pub struct ContainedPipedChild {
    pub child: ContainedChild,
    pub stdin: std::fs::File,
    pub stdout: std::fs::File,
    pub stderr: std::fs::File,
}

#[derive(Debug, Error)]
pub enum ContainmentError {
    #[error("process_spawn_failed:{0}")]
    Spawn(String),
    #[error("job_create_failed:{0}")]
    JobCreate(u32),
    #[error("job_policy_failed:{0}")]
    JobPolicy(u32),
    #[error("job_assign_failed:{0}")]
    JobAssign(u32),
    #[error("process_resume_failed:{0}")]
    Resume(u32),
    #[error("contained_suspended_spawn_unsupported")]
    Unsupported,
}

/// Evidence from an owned Job handle, or reconciliation of the immutable named
/// Job of a validated durable pre-resume launch record. A PID or IPC claim alone
/// is never sufficient.
///
/// Evidence created only from this native owner's cleanup scope, never from a
/// caller-supplied PID or IPC DTO. POSIX process groups permit deliberate escape;
/// they do not provide the Windows Job object's containment guarantee.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContainmentReceipt {
    identity: uuid::Uuid,
    root_pid: u32,
}
impl ContainmentReceipt {
    pub(crate) fn identity(&self) -> uuid::Uuid { self.identity }
    pub(crate) fn root_pid(&self) -> u32 { self.root_pid }

    /// A receipt for a fake supervised child, so the supervisor's REAL monitor
    /// loop can be driven with containment identities without spawning a
    /// process.
    ///
    /// The type's guarantee — evidence only from an owned native scope — is
    /// unchanged in the shipped shell: this is `#[cfg(test)]` and is not
    /// compiled into it. It exists because the monitor refuses to let go of a
    /// child that reports an identity and cannot produce a receipt (it keeps
    /// the handle and polls again, forever), so a fake with an identity and no
    /// receipt cannot be restarted at all — and the identity is precisely what
    /// the restart edge reads.
    #[cfg(test)]
    pub(crate) fn for_fake_child(identity: uuid::Uuid, root_pid: u32) -> Self {
        Self { identity, root_pid }
    }
}
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ContainmentVerificationError {
    #[error("containment_handle_unavailable")] Unavailable,
    #[error("containment_termination_failed:{0}")] Termination(u32),
    #[error("containment_query_failed:{0}")] Query(u32),
    #[error("containment_empty_unconfirmed")] Unconfirmed,
    #[error("containment_verification_unsupported")] Unsupported,
}

fn wait_for_empty(
    mut query: impl FnMut() -> Result<u32, ContainmentVerificationError>,
    mut deadline_elapsed: impl FnMut() -> bool,
    mut wait: impl FnMut(),
) -> Result<(), ContainmentVerificationError> {
    loop {
        if query()? == 0 { return Ok(()); }
        if deadline_elapsed() { return Err(ContainmentVerificationError::Unconfirmed); }
        wait();
    }
}

#[cfg(any(windows, test))]
fn environment_block(env: &BTreeMap<String, String>) -> Result<Vec<u16>, ContainmentError> {
    if env.iter().any(|(key, value)| key.contains('\0') || value.contains('\0')) {
        return Err(ContainmentError::Spawn("environment_contains_nul".into()));
    }
    let mut entries: Vec<_> = env.iter().collect();
    entries.sort_by(|(left, _), (right, _)| {
        // Keep the stable ASCII-folded order without allocating two keys per comparison.
        let folded = |byte: u8| byte.to_ascii_uppercase();
        left.bytes().map(folded).cmp(right.bytes().map(folded))
    });
    let mut block = Vec::new();
    for (key, value) in entries {
        block.extend(key.encode_utf16());
        block.push(b'=' as u16);
        block.extend(value.encode_utf16());
        block.push(0);
    }
    if block.is_empty() { block.push(0); }
    block.push(0);
    Ok(block)
}

#[cfg(test)]
#[path = "contained_process_environment_tests.rs"]
mod environment_tests;

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ffi::OsStr;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, SetHandleInformation, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, OpenJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        QueryInformationJobObject, JobObjectBasicAccountingInformation, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, GetExitCodeProcess, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW,
        CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION,
        STARTUPINFOEXW, STARTF_USESTDHANDLES, EXTENDED_STARTUPINFO_PRESENT,
        InitializeProcThreadAttributeList, UpdateProcThreadAttribute, DeleteProcThreadAttributeList,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST, LPPROC_THREAD_ATTRIBUTE_LIST,
    };


    pub struct ContainedChild {
        job: HANDLE,
        process: HANDLE,
        thread: HANDLE,
        pub pid: u32,
        identity: uuid::Uuid,
    }

    // SAFETY: these are owned kernel handles, usable from any thread. Moving
    // the owner transfers the only close/resume/terminate authority; mutating
    // operations require `&mut self`, and no thread-affine state is stored.
    unsafe impl Send for ContainedChild {}

    impl ContainedChild {
        pub(crate) fn identity(&self) -> uuid::Uuid { self.identity }

        pub(crate) fn never_started_confirmed(&self) -> bool { false }

        /// Called only after the native owner has published this exact owned
        /// creation. Callers serialize resume/stop with the child-local lock,
        /// never with the application activity mutex.
        pub(crate) fn resume(&mut self) -> Result<(), ContainmentError> {
            if self.thread.is_null() { return Err(ContainmentError::Resume(0)); }
            // SAFETY: `thread` is the suspended thread owned by this child;
            // exclusive access prevents another resume or close during the call.
            if unsafe { ResumeThread(self.thread) } == u32::MAX {
                // SAFETY: reads the calling thread's error from ResumeThread.
                return Err(ContainmentError::Resume(unsafe { GetLastError() }));
            }
            // SAFETY: this is the sole owner; nulling below prevents a second close.
            unsafe { CloseHandle(self.thread) };
            self.thread = null_mut();
            Ok(())
        }

        pub(crate) fn terminate_and_confirm_empty(&mut self, timeout: std::time::Duration) -> Result<ContainmentReceipt, ContainmentVerificationError> {
            if self.job.is_null() { return Err(ContainmentVerificationError::Unavailable); }
            // SAFETY: the owner holds this non-null Job until Drop, excluded by &mut self.
            let job = unsafe { BorrowedHandle::borrow_raw(self.job) };
            confirm_job_empty(job, timeout, true)?;
            Ok(ContainmentReceipt { identity: self.identity, root_pid: self.pid })
        }

        /// The root's exit code once it has really ended, else None.
        ///
        /// Ended means its handle is signaled. GetExitCodeProcess alone is not
        /// enough: while the process runs its own exit (DLL detach after the
        /// other threads are gone) it already answers the code it is exiting
        /// with. A job stop in that window (the S40-02 watcher acts on Some)
        /// rewrites the code to the job's 1: W84 saw Some(1) for a Node child
        /// that wrote everything and exited 0, with nothing on stderr. A
        /// signaled handle also tells a real exit code 259 from STILL_ACTIVE.
        pub fn exit_code(&self) -> Option<u32> {
            // SAFETY: the process handle stays owned for this shared borrow;
            // a zero timeout only reads its signaled state.
            if unsafe { WaitForSingleObject(self.process, 0) } != WAIT_OBJECT_0 {
                return None;
            }
            let mut code = 0_u32;
            // SAFETY: as above; `code` is a valid writable u32 for the call.
            (unsafe { GetExitCodeProcess(self.process, &mut code) } != 0).then_some(code)
        }

        pub fn terminate(&mut self) {
            if !self.job.is_null() {
                // SAFETY: the non-null job is still owned here, with exclusive access.
                unsafe { TerminateJobObject(self.job, 1) };
            } else if !self.process.is_null() {
                // SAFETY: the fallback process handle is owned and has not been closed.
                unsafe { TerminateProcess(self.process, 1) };
            }
        }
    }

    impl Drop for ContainedChild {
        fn drop(&mut self) {
            self.terminate();
            // SAFETY: Drop has exclusive ownership of these distinct handles;
            // each non-null handle is closed once, then cleared below.
            unsafe {
                if !self.thread.is_null() { CloseHandle(self.thread); }
                if !self.process.is_null() {
                    CloseHandle(self.process);
                }
                if !self.job.is_null() {
                    CloseHandle(self.job);
                }
            }
            self.process = null_mut();
            self.thread = null_mut();
            self.job = null_mut();
        }
    }

    pub fn spawn_contained(
        executable: &Path,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<ContainedChild, ContainmentError> {
        let mut child = create_contained_suspended(executable, args, cwd, env)?;
        child.resume()?;
        Ok(child)
    }

    pub fn create_contained_suspended(
        executable: &Path,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<ContainedChild, ContainmentError> {
        create_suspended_inner(executable, args, cwd, env, None, uuid::Uuid::new_v4(), false)
    }

    struct AttributeList {
        storage: Vec<usize>,
        handles: Option<Box<[HANDLE;3]>>,
        jobs: Box<[HANDLE;1]>,
        initialized: bool,
    }
    impl AttributeList {
        fn pointer(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST { self.storage.as_mut_ptr().cast() }
        fn for_job(job:HANDLE,handles:Option<&[HANDLE;3]>)->Result<Self,ContainmentError>{
            let count=1+u32::from(handles.is_some());
            let mut size=0;
            // SAFETY: null is the documented size-query form; `size` is writable.
            unsafe {InitializeProcThreadAttributeList(null_mut(),count,0,&mut size);}
            let mut list=Self{storage:vec![0;size.div_ceil(size_of::<usize>())],
                handles:handles.map(|h|Box::new(*h)),jobs:Box::new([job]),initialized:false};
            // SAFETY: aligned storage has the requested size, and both boxed
            // arrays remain at fixed addresses until after CreateProcessW.
            if unsafe {InitializeProcThreadAttributeList(list.pointer(),count,0,&mut size)}==0{
                return Err(ContainmentError::Spawn(format!("attribute_init:{}",unsafe{GetLastError()})));
            }
            list.initialized=true;
            // SAFETY: the owned Job is valid for the whole creation call. The
            // kernel assigns the process atomically with creation, eliminating
            // a parent-crash window between CreateProcess and job assignment.
            if unsafe {UpdateProcThreadAttribute(list.pointer(),0,PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                list.jobs.as_ptr().cast(),size_of::<[HANDLE;1]>(),null_mut(),null())}==0{
                return Err(ContainmentError::Spawn(format!("attribute_jobs:{}",unsafe{GetLastError()})));
            }
            if let Some(handles)=list.handles.as_ref(){
                let pointer=handles.as_ptr();
                // SAFETY: only the exact three intended pipes are inherited;
                // all storage and handles stay alive until creation returns.
                if unsafe {UpdateProcThreadAttribute(list.pointer(),0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    pointer.cast(),size_of::<[HANDLE;3]>(),null_mut(),null())}==0{
                    return Err(ContainmentError::Spawn(format!("attribute_handles:{}",unsafe{GetLastError()})));
                }
            }
            Ok(list)
        }
    }
    impl Drop for AttributeList {
        fn drop(&mut self) {
            if self.initialized {
                // SAFETY: initialization succeeded and the storage is still
                // allocated; this sole owner deletes the list exactly once.
                unsafe { DeleteProcThreadAttributeList(self.pointer()) };
            }
        }
    }

    fn pipe() -> Result<(OwnedHandle,OwnedHandle),ContainmentError> {
        let mut read=null_mut();let mut write=null_mut();
        let attributes=SECURITY_ATTRIBUTES {nLength:size_of::<SECURITY_ATTRIBUTES>() as u32,lpSecurityDescriptor:null_mut(),bInheritHandle:1};
        // SAFETY: distinct writable handle outputs and initialized attributes
        // remain live for the call; successful outputs are adopted below.
        if unsafe {CreatePipe(&mut read,&mut write,&attributes,0)}==0 {
            // SAFETY: reads this thread's error from the failed CreatePipe.
            return Err(ContainmentError::Spawn(format!("pipe:{}",unsafe {GetLastError()})));
        }
        // SAFETY: successful CreatePipe transfers two distinct owned handles;
        // no other Rust owner exists and OwnedHandle will close each once.
        Ok(unsafe {(OwnedHandle::from_raw_handle(read),OwnedHandle::from_raw_handle(write))})
    }

    pub fn create_contained_suspended_piped(executable:&Path,args:&[String],cwd:&Path,env:&BTreeMap<String,String>)->Result<ContainedPipedChild,ContainmentError> {
        create_piped_inner(executable,args,cwd,env,uuid::Uuid::new_v4(),false)
    }

    /// The native custody journal allocates this identity and persists its
    /// launch intent before creation; it arms the record before calling resume.
    pub fn create_contained_suspended_piped_with_identity(executable:&Path,args:&[String],cwd:&Path,env:&BTreeMap<String,String>,identity:uuid::Uuid)->Result<ContainedPipedChild,ContainmentError> {
        create_piped_inner(executable,args,cwd,env,identity,true)
    }

    fn create_piped_inner(executable:&Path,args:&[String],cwd:&Path,env:&BTreeMap<String,String>,identity:uuid::Uuid,named:bool)->Result<ContainedPipedChild,ContainmentError> {
        let (child_in,parent_in)=pipe()?;let (parent_out,child_out)=pipe()?;let (parent_err,child_err)=pipe()?;
        for parent in [&parent_in,&parent_out,&parent_err] {
            // SAFETY: the borrowed pipe handle stays owned by `parent`; this
            // only clears inheritance and does not consume the handle.
            if unsafe {SetHandleInformation(parent.as_raw_handle(),HANDLE_FLAG_INHERIT,0)}==0 {
                // SAFETY: reads this thread's error from SetHandleInformation.
                return Err(ContainmentError::Spawn(format!("pipe_inheritance:{}",unsafe {GetLastError()})));
            }
        }
        let handles=[child_in.as_raw_handle(),child_out.as_raw_handle(),child_err.as_raw_handle()];
        let child=create_suspended_inner(executable,args,cwd,env,Some(handles),identity,named)?;
        Ok(ContainedPipedChild {child,stdin:parent_in.into(),stdout:parent_out.into(),stderr:parent_err.into()})
    }

    fn create_suspended_inner(executable:&Path,args:&[String],cwd:&Path,env:&BTreeMap<String,String>,handles:Option<[HANDLE;3]>,identity:uuid::Uuid,named:bool)->Result<ContainedChild,ContainmentError> {
        if env.is_empty() { return Err(ContainmentError::Spawn("explicit_environment_required".into())); }
        // Validate every NUL-terminated input before allocating kernel handles.
        let mut application = wide(executable.as_os_str())?;
        let mut command_line = wide(OsStr::new(&build_command_line(executable, args)))?;
        let current_directory = wide(cwd.as_os_str())?;
        let mut environment = environment_block(env)?;
        let name=if named {Some(wide(OsStr::new(&job_name(identity)))?)}else{None};
        // SAFETY: default security and either the stable UTF-16 custody name
        // or the legacy unnamed-job form. Storage outlives the creation call.
        let job = unsafe { CreateJobObjectW(null(), name.as_ref().map_or(null(),|value|value.as_ptr())) };
        // SAFETY: GetLastError immediately follows creation, before any other
        // Win32 call can replace ERROR_ALREADY_EXISTS.
        let creation_status=unsafe { GetLastError() };
        if job.is_null() {
            // SAFETY: reads this thread's error from the failed creation.
            return Err(ContainmentError::JobCreate(unsafe { GetLastError() }));
        }
        if named && creation_status==183 {
            // SAFETY: only this newly opened reference is closed. Never arm,
            // terminate, or assign a process to a pre-existing named job.
            unsafe { CloseHandle(job) };
            return Err(ContainmentError::JobCreate(183));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `job` is owned and `limits` is an initialized structure of
        // exactly the size and type required by this information class.
        let policy_ok = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if policy_ok == 0 {
            // SAFETY: reads this thread's error before closing the job can change it.
            let code = unsafe { GetLastError() };
            // SAFETY: the job is still owned locally and has no child assigned.
            unsafe { CloseHandle(job) };
            return Err(ContainmentError::JobPolicy(code));
        }

        let mut attributes=match AttributeList::for_job(job,handles.as_ref()){
            Ok(value)=>value,
            Err(error)=>{unsafe {CloseHandle(job)};return Err(error)}
        };
        let mut startup: STARTUPINFOEXW = STARTUPINFOEXW::default();
        startup.StartupInfo.cb=size_of::<STARTUPINFOEXW>() as u32;
        startup.lpAttributeList=attributes.pointer();
        if let Some(handles)=attributes.handles.as_ref() {
            let [input,output,error]=**handles;
            startup.StartupInfo.dwFlags=STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput=input;startup.StartupInfo.hStdOutput=output;startup.StartupInfo.hStdError=error;
        }
        let mut process_info: PROCESS_INFORMATION = PROCESS_INFORMATION::default();

        // SAFETY: all UTF-16 buffers and startup attributes outlive this call;
        // command_line is writable, environment is double-NUL terminated,
        // process_info is writable, and inherited handles stay owned by the
        // caller until creation returns. Successful outputs are adopted below.
        let created = unsafe {
            CreateProcessW(
                application.as_mut_ptr(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                i32::from(handles.is_some()),
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                environment.as_mut_ptr() as *const _,
                current_directory.as_ptr(),
                &startup.StartupInfo,
                &mut process_info,
            )
        };
        if created == 0 {
            // SAFETY: captures this thread's creation error before closing the job.
            let code = unsafe { GetLastError() };
            // SAFETY: locally owned job, not transferred to a ContainedChild.
            unsafe { CloseHandle(job) };
            return Err(ContainmentError::Spawn(code.to_string()));
        }

        // Job membership already exists here: PROC_THREAD_ATTRIBUTE_JOB_LIST
        // makes creation fail atomically if the kernel cannot assign the Job.
        Ok(ContainedChild {
            job,
            identity,
            process: process_info.hProcess,
            thread: process_info.hThread,
            pid: process_info.dwProcessId,
        })
    }

    /// Call only for a validated durable native launch record. It is not a
    /// PID recovery API: the immutable Job name is the owned kernel object.
    pub fn recover_named_containment(identity:uuid::Uuid,root_pid:u32,timeout:std::time::Duration)->Result<ContainmentReceipt,ContainmentVerificationError> {
        confirm_named_containment(identity,root_pid,timeout,true)
    }

    /// A live owner's proof request must never stop its provider. Only observed
    /// emptiness succeeds; a live member remains Unconfirmed.
    pub fn verify_named_containment_empty(identity:uuid::Uuid,root_pid:u32,timeout:std::time::Duration)->Result<ContainmentReceipt,ContainmentVerificationError> {
        confirm_named_containment(identity,root_pid,timeout,false)
    }

    fn confirm_named_containment(identity:uuid::Uuid,root_pid:u32,timeout:std::time::Duration,terminate:bool)->Result<ContainmentReceipt,ContainmentVerificationError> {
        let name=job_name(identity).encode_utf16().chain(Some(0)).collect::<Vec<_>>();
        // JOB_OBJECT_QUERY (0x4) | JOB_OBJECT_TERMINATE (0x8).
        // SAFETY: terminated name storage remains alive; the returned reference
        // is owned locally and never inherited by the provider or its children.
        let job=unsafe {OpenJobObjectW(0x0004|if terminate {0x0008}else{0},0,name.as_ptr())};
        if job.is_null(){
            // SAFETY: reads the error of the immediately preceding OpenJobObjectW.
            let code=unsafe {GetLastError()};
            // A durable record was written before creation and was armed before
            // resume. No object means either it was never created, or its last
            // reference closed with KILL_ON_JOB_CLOSE. A live owned writer cannot
            // survive either state. Every other lookup error remains unknown.
            return named_job_absence(identity,root_pid,code);
        }
        // SAFETY: OpenJobObjectW transferred this one owned handle. RAII closes
        // it after every failure, with the same kill-on-close policy retained.
        let owned=unsafe {OwnedHandle::from_raw_handle(job)};
        confirm_job_empty(owned.as_handle(), timeout, terminate)?;
        Ok(ContainmentReceipt { identity, root_pid })
    }

    // Only the owner and recovery may terminate. A verification opens the Job
    // with query rights alone and must observe zero even with a zero timeout.
    fn confirm_job_empty(
        job: BorrowedHandle<'_>,
        timeout: std::time::Duration,
        terminate: bool,
    ) -> Result<(), ContainmentVerificationError> {
        use std::time::{Duration, Instant};
        // SAFETY: both callers keep the Job alive for the entire borrow.
        if terminate && unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
            // SAFETY: capture this thread's error immediately after termination failed.
            return Err(ContainmentVerificationError::Termination(unsafe { GetLastError() }));
        }
        let deadline = Instant::now() + timeout.min(Duration::from_secs(5));
        wait_for_empty(
            || {
                let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                // SAFETY: the borrowed Job remains open and the writable buffer
                // has the exact type and size for this information class.
                if unsafe {
                    QueryInformationJobObject(
                        job.as_raw_handle(), JobObjectBasicAccountingInformation,
                        (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                        size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut(),
                    )
                } == 0 {
                    // SAFETY: capture this thread's error immediately after the failed query.
                    return Err(ContainmentVerificationError::Query(unsafe { GetLastError() }));
                }
                Ok(accounting.ActiveProcesses)
            },
            || Instant::now() >= deadline,
            || std::thread::sleep(Duration::from_millis(10)),
        )
    }

    #[cfg(test)]
    mod atomic_creation_tests {
        use super::*;
        #[test]
        fn kernel_job_assignment_is_present_at_createprocess_return_without_a_later_assign_call() {
            // Exercise the same attribute owner passed by production creation.
            // There is deliberately no post-CreateProcess assignment here.
            let job=unsafe {CreateJobObjectW(null(),null())};
            assert!(!job.is_null());
            let mut attributes=AttributeList::for_job(job,None).expect("atomic job attribute");
            let executable=std::env::current_exe().unwrap();
            let mut application=wide(executable.as_os_str()).unwrap();
            let mut command=wide(OsStr::new(&build_command_line(&executable,&[]))).unwrap();
            let mut startup=STARTUPINFOEXW::default();
            startup.StartupInfo.cb=size_of::<STARTUPINFOEXW>() as u32;
            startup.lpAttributeList=attributes.pointer();
            let mut info=PROCESS_INFORMATION::default();
            // SAFETY: initialized stable UTF16/startup/output buffers; the test
            // process stays suspended and can never execute a test recursively.
            let created=unsafe {CreateProcessW(application.as_mut_ptr(),command.as_mut_ptr(),null(),null(),0,
                CREATE_SUSPENDED|CREATE_NO_WINDOW|EXTENDED_STARTUPINFO_PRESENT,null(),null(),&startup.StartupInfo,&mut info)};
            if created==0 {unsafe {CloseHandle(job)};panic!("CreateProcessW: {}",unsafe {GetLastError()});}
            let child=ContainedChild{job,process:info.hProcess,thread:info.hThread,pid:info.dwProcessId,identity:uuid::Uuid::new_v4()};
            let mut in_job=0;
            // SAFETY: both handles are owned, live, and have not been reassigned.
            assert_ne!(unsafe {windows_sys::Win32::System::JobObjects::IsProcessInJob(child.process,child.job,&mut in_job)},0);
            assert_eq!(in_job,1,"atomic job list must bind before CreateProcess returns");
        }
    }

    fn wide(value: &OsStr) -> Result<Vec<u16>, ContainmentError> {
        let mut units: Vec<u16> = value.encode_wide().collect();
        if units.contains(&0) {
            return Err(ContainmentError::Spawn("process_string_contains_nul".into()));
        }
        units.push(0);
        Ok(units)
    }

    fn build_command_line(executable: &Path, args: &[String]) -> String {
        std::iter::once(executable.to_string_lossy().into_owned())
            .chain(args.iter().cloned())
            .map(|argument| quote_windows_argument(&argument))
            .collect::<Vec<_>>()
            .join(" ")
    }

    fn quote_windows_argument(value: &str) -> String {
        if !value.is_empty()
            && !value
                .chars()
                .any(|character| character.is_whitespace() || character == '"')
        {
            return value.to_owned();
        }
        let mut quoted = String::from("\"");
        let mut backslashes = 0;
        for character in value.chars() {
            if character == '\\' {
                backslashes += 1;
            } else if character == '"' {
                quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
                quoted.push('"');
                backslashes = 0;
            } else {
                quoted.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
                quoted.push(character);
            }
        }
        quoted.push_str(&"\\".repeat(backslashes * 2));
        quoted.push('"');
        quoted
    }
}

#[cfg(not(windows))]
#[path = "platform/contained_process.rs"]
mod platform;

#[cfg(unix)]
pub fn create_contained_guardian_piped(
    helper: &Path,
    launch: &serde_json::Value,
    env: &BTreeMap<String, String>,
) -> Result<ContainedPipedChild, ContainmentError> {
    let piped = guardian::create(helper, launch, env)?;
    Ok(ContainedPipedChild {
        child: platform::from_guardian(piped.child),
        stdin: piped.stdin,
        stdout: piped.stdout,
        stderr: piped.stderr,
    })
}

fn job_name(identity:uuid::Uuid)->String {format!("Global\\Codevalanche.AgentTurn.{identity}")}

fn named_job_absence(identity:uuid::Uuid,root_pid:u32,error:u32)->Result<ContainmentReceipt,ContainmentVerificationError>{
    if error==2 {Ok(ContainmentReceipt{identity,root_pid})}
    else {Err(ContainmentVerificationError::Query(error))}
}

pub use platform::{spawn_contained, create_contained_suspended_piped, create_contained_suspended_piped_with_identity, recover_named_containment, verify_named_containment_empty, ContainedChild};

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};

    #[test]
    fn a_node_verifier_descendant_is_owned_by_the_sidecar_job() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut candidates = vec![
            manifest.join("../../scratchpad/consolidated-node-runtime/node.exe"),
            manifest.join("runtime/node/node.exe"),
        ];
        if let Some(paths) = std::env::var_os("PATH") {
            candidates
                .extend(std::env::split_paths(&paths).map(|directory| directory.join("node.exe")));
        }
        let node = candidates
            .into_iter()
            .find_map(|candidate| {
                candidate
                    .is_file()
                    .then(|| candidate.canonicalize().ok())
                    .flatten()
            })
            .expect("Node runtime required for the desktop descendant integration test");
        let root =
            std::env::temp_dir().join(format!("codevalanche-journal-job-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let marker = root.join("child.json");
        let child_script = format!(
            "require('node:fs').writeFileSync({},JSON.stringify({{pid:process.pid,parentPid:process.ppid}}));setInterval(()=>{{}},1000)",
            serde_json::to_string(&marker.to_string_lossy()).unwrap(),
        );
        let script = format!(
            "require('node:child_process').spawn(process.execPath,['-e',{}],{{stdio:'ignore',windowsHide:true,detached:false}});setInterval(()=>{{}},1000)",
            serde_json::to_string(&child_script).unwrap(),
        );
        let mut environment = BTreeMap::new();
        for name in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Ok(value) = std::env::var(name) {
                environment.insert(name.to_owned(), value);
            }
        }
        let sidecar = spawn_contained(&node, &["-e".into(), script], &root, &environment).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let observation: serde_json::Value = loop {
            if let Ok(text) = std::fs::read_to_string(&marker) {
                if let Ok(value) = serde_json::from_str(&text) {
                    break value;
                }
            }
            assert!(
                Instant::now() < deadline,
                "child did not report its identity"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(
            observation["parentPid"].as_u64(),
            Some(u64::from(sidecar.pid))
        );
        let child_pid = u32::try_from(observation["pid"].as_u64().unwrap()).unwrap();
        assert_ne!(child_pid, sidecar.pid);
        // Keep the child's handle across termination: a reused PID cannot pass.
        // SAFETY: OpenProcess takes a PID value, returns a new owned handle, and requests only SYNCHRONIZE.
        let handle = unsafe { OpenProcess(0x0010_0000, 0, child_pid) }; // SYNCHRONIZE
        assert!(!handle.is_null(), "owned child handle");
        // SAFETY: The non-null process handle is owned by this test and remains open during the wait.
        let before = unsafe { WaitForSingleObject(handle, 0) };
        drop(sidecar);
        // SAFETY: The test still owns this process handle even after the job owner was dropped.
        let outcome = unsafe { WaitForSingleObject(handle, 5_000) };
        // SAFETY: This test closes its independently owned process handle once, after the last wait.
        unsafe { CloseHandle(handle) };
        assert_eq!(
            before, WAIT_TIMEOUT,
            "the descendant was alive before its owner stopped"
        );
        assert_eq!(
            outcome, WAIT_OBJECT_0,
            "the verifier must not outlive its sidecar Job"
        );
        let _ = std::fs::remove_file(marker);
        let _ = std::fs::remove_dir(root);
    }
}

#[cfg(all(test, windows))]
mod owned_containment_tests {
use super::*;
use std::time::{Duration,Instant};
use windows_sys::Win32::Foundation::{CloseHandle,WAIT_OBJECT_0,WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::{OpenProcess,WaitForSingleObject};
    #[test]
    fn u05_explicit_empty_environment_never_inherits_native_parent_secrets() {
        use std::io::Read;
        let executable=std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
        let root=tempfile::tempdir().unwrap();let key=format!("U05_SECRET_{}",uuid::Uuid::new_v4().simple());
        let canary=format!("synthetic-secret-{}",uuid::Uuid::new_v4());
        std::env::set_var(&key,&canary);
        let script=format!("process.stdout.write(process.env[{}]===undefined?'explicit-minimal':'inherited')",serde_json::to_string(&key).unwrap());
        let args=["-e".into(),script];
        let refused=create_contained_suspended_piped(&executable,&args,root.path(),&BTreeMap::new());
        assert!(matches!(refused,Err(ContainmentError::Spawn(reason)) if reason=="explicit_environment_required"));
        let environment=BTreeMap::from([("SystemRoot".into(),std::env::var("SystemRoot").unwrap())]);
        let created=create_contained_suspended_piped(&executable,&args,root.path(),&environment);
        std::env::remove_var(&key);
        let mut piped=created.unwrap();let (sender,receiver)=std::sync::mpsc::channel();
        std::thread::spawn(move||{let mut output=String::new();let result=piped.stdout.read_to_string(&mut output);let _=sender.send((result,output));});
        piped.child.resume().unwrap();let observed=receiver.recv_timeout(Duration::from_secs(5));
        piped.child.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();
        let (result,text)=observed.unwrap();result.unwrap();assert_eq!(text,"explicit-minimal");assert!(!text.contains(&canary));
    }
    #[test]
    fn u05_piped_child_cannot_execute_before_resume_and_cancelled_creation_never_runs() {
        use std::io::{Read,Write};
        let node=std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
        let root=tempfile::tempdir().unwrap();let marker=root.path().join("executed");
        // Windows names are case-insensitive: cmd/PowerShell spell `windir`,
        // Git Bash (MSYS) hands its children `SYSTEMROOT`. An exact-case
        // filter silently dropped one of them from the child's environment.
        let environment=std::env::vars().filter(|(name,_)| ["SystemRoot","WINDIR","TEMP","TMP"].iter().any(|wanted| name.eq_ignore_ascii_case(wanted))).collect();
        let script=format!("require('node:fs').writeFileSync({},'yes');process.stdin.once('data',b=>{{process.stdout.write(b);process.exit(0)}})",serde_json::to_string(&marker.to_string_lossy()).unwrap());
        let mut cancelled=create_contained_suspended_piped(&node,&["-e".into(),script.clone()],root.path(),&environment).unwrap();
        assert!(!marker.exists());cancelled.child.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();assert!(!marker.exists());
        let mut piped=create_contained_suspended_piped(&node,&["-e".into(),script],root.path(),&environment).unwrap();
        assert!(!marker.exists());
        let (sender,receiver)=std::sync::mpsc::channel();
        std::thread::spawn(move || {let mut output=String::new();let result=piped.stdout.read_to_string(&mut output);let _=sender.send((result,output));});
        let mut stderr=piped.stderr;let errors=std::thread::spawn(move || {let mut output=String::new();let _=stderr.read_to_string(&mut output);output});
        piped.child.resume().unwrap();piped.stdin.write_all(b"owned-pipe").unwrap();
        let output=receiver.recv_timeout(Duration::from_secs(5));
        piped.child.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();
        let errors=errors.join().unwrap();
        let (result,text)=output.unwrap();result.unwrap();assert_eq!(text,"owned-pipe","child stderr: {errors}");assert!(marker.exists());
    }
    #[test]
    fn u05_supervisor_retains_the_owned_handle_until_a_transient_query_failure_recovers() {
        use crate::sidecar_supervisor::{SupervisedChild, SidecarSupervisor, SupervisorPolicy};
        use std::sync::{Arc, atomic::{AtomicBool, AtomicUsize, Ordering}};
        struct Transient { child: ContainedChild, fail: Arc<AtomicBool>, attempts: Arc<AtomicUsize> }
        impl SupervisedChild for Transient {
            fn pid(&self)->u32 { self.child.pid }
            fn exit_code(&self)->Option<u32> { self.child.exit_code() }
            fn containment_identity(&self)->Option<uuid::Uuid> { Some(self.child.identity()) }
            fn terminate_and_confirm_empty(&mut self, timeout:Duration)->Result<ContainmentReceipt,ContainmentVerificationError> {
                self.attempts.fetch_add(1,Ordering::SeqCst);
                if self.fail.load(Ordering::SeqCst) { return Err(ContainmentVerificationError::Query(5)); }
                self.child.terminate_and_confirm_empty(timeout)
            }
        }
        let node=std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
        let root=tempfile::tempdir().unwrap();
        let environment=crate::contained_process::test_child_environment();
        let child=spawn_contained(&node,&["-e".into(),"process.exit(0)".into()],root.path(),&environment).unwrap();
        let identity=child.identity();let fail=Arc::new(AtomicBool::new(true));let attempts=Arc::new(AtomicUsize::new(0));
        let launches=Arc::new(AtomicUsize::new(0));let launched=launches.clone();
        let mut supervisor=SidecarSupervisor::adopt_with_policy(Box::new(Transient {child,fail:fail.clone(),attempts:attempts.clone()}),Arc::new(move |_| {launched.fetch_add(1,Ordering::SeqCst);Err("fixture_no_replacement".into())}),SupervisorPolicy {poll_interval:Duration::from_millis(5),backoff:[Duration::from_millis(5);3],restart_window:Duration::from_secs(600)});
        let observed=Arc::new(AtomicBool::new(false));let seen=observed.clone();
        supervisor.status().set_native_lifecycle_observer(Arc::new(move |event| {if let Some(receipt)=event.containment { assert_eq!(receipt.identity(),identity);seen.store(true,Ordering::SeqCst); }}));
        let deadline=Instant::now()+Duration::from_secs(5);
        while attempts.load(Ordering::SeqCst)<2 {assert!(Instant::now()<deadline);std::thread::sleep(Duration::from_millis(5));}
        assert_eq!(launches.load(Ordering::SeqCst),0);assert!(!observed.load(Ordering::SeqCst));
        fail.store(false,Ordering::SeqCst);
        while !observed.load(Ordering::SeqCst) {assert!(Instant::now()<deadline);std::thread::sleep(Duration::from_millis(5));}
        supervisor.shutdown();
    }
    #[test]
    fn u05_exited_parent_is_not_empty_job_and_verified_receipt_covers_live_descendant() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut candidates = vec![
            manifest.join("../../scratchpad/consolidated-node-runtime/node.exe"),
            manifest.join("runtime/node/node.exe"),
        ];
        if let Some(paths) = std::env::var_os("PATH") {
            candidates
                .extend(std::env::split_paths(&paths).map(|directory| directory.join("node.exe")));
        }
        let node = candidates
            .into_iter()
            .find_map(|candidate| {
                candidate
                    .is_file()
                    .then(|| candidate.canonicalize().ok())
                    .flatten()
            })
            .expect("Node runtime required for the desktop descendant integration test");
        let root =
            std::env::temp_dir().join(format!("codevalanche-journal-job-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let marker = root.join("child.json");
        let child_script = format!(
            "require('node:fs').writeFileSync({},JSON.stringify({{pid:process.pid,parentPid:process.ppid}}));setInterval(()=>{{}},1000)",
            serde_json::to_string(&marker.to_string_lossy()).unwrap(),
        );
        let script = format!(
            "require('node:child_process').spawn(process.execPath,['-e',{}],{{stdio:'ignore',windowsHide:true,detached:true}}).unref()",
            serde_json::to_string(&child_script).unwrap(),
        );
        let mut environment = BTreeMap::new();
        for name in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Ok(value) = std::env::var(name) {
                environment.insert(name.to_owned(), value);
            }
        }
        let mut sidecar = spawn_contained(&node, &["-e".into(), script], &root, &environment).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let observation: serde_json::Value = loop {
            if let Ok(text) = std::fs::read_to_string(&marker) {
                if let Ok(value) = serde_json::from_str(&text) {
                    break value;
                }
            }
            assert!(
                Instant::now() < deadline,
                "child did not report its identity"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(
            observation["parentPid"].as_u64(),
            Some(u64::from(sidecar.pid))
        );
        let child_pid = u32::try_from(observation["pid"].as_u64().unwrap()).unwrap();
        assert_ne!(child_pid, sidecar.pid);
        // Keep the child's handle across termination: a reused PID cannot pass.
        // SAFETY: OpenProcess requests SYNCHRONIZE on a PID value and returns an independent owned handle.
        let handle = unsafe { OpenProcess(0x0010_0000, 0, child_pid) }; // SYNCHRONIZE
        assert!(!handle.is_null(), "owned child handle");
        // SAFETY: The non-null process handle remains owned and open throughout the wait.
        let before = unsafe { WaitForSingleObject(handle, 0) };
        let deadline = Instant::now() + Duration::from_secs(5);
        while sidecar.exit_code().is_none() {
            assert!(Instant::now() < deadline, "fixture parent must exit while its descendant remains");
            std::thread::sleep(Duration::from_millis(10));
        }
        // SAFETY: The test still owns this process handle; no pointer arguments or ownership transfer occur.
        assert_eq!(unsafe { WaitForSingleObject(handle, 0) }, WAIT_TIMEOUT,
            "parent exit is not evidence of descendant containment");
        let identity = sidecar.identity();
        use crate::commands::authorities::update_backend_operations::{BackendOperations,OperationRequest};
        let mut registry = BackendOperations::default();
        registry.register_generation_owned("old-generation",Some(identity)).unwrap();
        let reserved:OperationRequest = serde_json::from_value(serde_json::json!({
            "protocolVersion":1,"generation":"old-generation","operationId":"owned-op","sequence":0,
            "command":{"method":"reserve","scope":{"tenantId":"fixture","userId":"fixture","workspaceId":"fixture","conversationId":"default","origin":"queue","admissionRequestId":"owned-admission","requestSha256":"a".repeat(64)}}
        })).unwrap();
        assert_eq!(registry.apply(&reserved,false).0["ok"],true);
        registry.register_generation_owned("replacement-generation",Some(uuid::Uuid::new_v4())).unwrap();
        assert_eq!(registry.outstanding(),1);assert!(registry.has_unknown());
        let receipt = sidecar.terminate_and_confirm_empty(Duration::from_secs(2)).expect("owned job is observed empty");
        assert_eq!(receipt.identity(), identity);
        assert_eq!(receipt.root_pid(), sidecar.pid);
        let mut foreign = BackendOperations::default();
        foreign.register_generation_owned("foreign",Some(uuid::Uuid::new_v4())).unwrap();
        assert_eq!(foreign.record_containment(&receipt),Err("backend_containment_owner_mismatch"));
        assert_eq!(registry.record_containment(&receipt),Ok(true));
        assert_eq!(registry.record_containment(&receipt),Ok(false));
        assert!(registry.generation_is_contained("old-generation"));
        assert_eq!(registry.outstanding(),1,"physical containment does not settle the journal/projection obligation");
        assert!(registry.has_unknown());
        let mut fresh=reserved.clone();fresh.generation="replacement-generation".into();fresh.operation_id="new-op".into();
        assert_eq!(registry.apply(&fresh,false).0["error"],"backend_operation_reconciliation_required");
        drop(sidecar);
        // SAFETY: The independent process handle remains open after the job owner was dropped.
        let outcome = unsafe { WaitForSingleObject(handle, 5_000) };
        // SAFETY: This is the final use of the independently owned handle; close it exactly once.
        unsafe { CloseHandle(handle) };
        assert_eq!(
            before, WAIT_TIMEOUT,
            "the descendant was alive before its owner stopped"
        );
        assert_eq!(
            outcome, WAIT_OBJECT_0,
            "the verifier must not outlive its sidecar Job"
        );
        let _ = std::fs::remove_file(marker);
        let _ = std::fs::remove_dir(root);
    }
}

#[cfg(test)]
mod containment_observation_tests {
 use super::*;
 #[test]
 fn u05_timeout_or_query_failure_never_becomes_empty_evidence() {
  assert_eq!(wait_for_empty(||Ok(1),||true,||panic!("deadline exhausted")),Err(ContainmentVerificationError::Unconfirmed));
  assert_eq!(wait_for_empty(||Err(ContainmentVerificationError::Query(5)),||false,||panic!("query failed")),Err(ContainmentVerificationError::Query(5)));
 }
 #[test]
 fn u05_only_an_observed_zero_completes_containment_poll() {
  let mut counts=[2,1,0].into_iter();let mut waits=0;
  assert_eq!(wait_for_empty(||Ok(counts.next().unwrap()),||false,||waits+=1),Ok(()));assert_eq!(waits,2);
 }
}

#[cfg(all(test, not(windows)))]
mod named_job_recovery_tests {
    use super::*;

    #[test]
    fn named_job_identity_has_no_session_or_pid_namespace_ambiguity() {
        let identity=uuid::Uuid::new_v4();
        assert_eq!(job_name(identity),format!("Global\\Codevalanche.AgentTurn.{identity}"));
        assert_eq!(named_job_absence(identity,17,2).unwrap().identity(),identity);
        for error in [0,3,5,6,87,183] {
            assert_eq!(named_job_absence(identity,17,error),Err(ContainmentVerificationError::Query(error)),
                "only ERROR_FILE_NOT_FOUND can mean that the validated durable job no longer exists");
        }
    }

    #[test]
    fn unsupported_platform_never_mints_named_job_closure_evidence() {
        let outcome = recover_named_containment(uuid::Uuid::new_v4(), std::process::id(), std::time::Duration::ZERO);
        assert_eq!(outcome, Err(ContainmentVerificationError::Unsupported));
        assert_eq!(verify_named_containment_empty(uuid::Uuid::new_v4(),std::process::id(),std::time::Duration::ZERO),Err(ContainmentVerificationError::Unsupported));
    }
}

#[cfg(all(test, windows))]
mod durable_named_job_tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn immutable_named_job_refuses_collision_and_reconciles_after_owner_handle_loss() {
        let root = tempfile::tempdir().unwrap();
        let environment = crate::contained_process::test_child_environment();
        let identity = uuid::Uuid::new_v4();
        let executable = std::env::current_exe().unwrap();
        let mut original = create_contained_suspended_piped_with_identity(&executable, &["--list".into()], root.path(), &environment, identity).unwrap();
        assert_eq!(original.child.identity(), identity);
        let collision = create_contained_suspended_piped_with_identity(&executable, &["--list".into()], root.path(), &environment, identity);
        assert!(matches!(collision, Err(ContainmentError::JobCreate(183))), "must never attach a foreign pre-existing job");
        assert_eq!(verify_named_containment_empty(identity,original.child.pid,Duration::ZERO),Err(ContainmentVerificationError::Unconfirmed),
            "read-only closure proof must not terminate a live suspended provider");
        let receipt = recover_named_containment(identity, original.child.pid, Duration::from_secs(2)).unwrap();
        assert_eq!(receipt.identity(), identity);
        assert_eq!(receipt.root_pid(), original.child.pid);
        // The original process is suspended throughout: no test code ran before
        // the durable owner had the chance to publish its armed launch record.
        original.child.terminate_and_confirm_empty(Duration::ZERO).unwrap();
        let pid = original.child.pid;
        drop(original);
        assert_eq!(recover_named_containment(identity, pid, Duration::ZERO).unwrap().identity(), identity,
            "a destroyed named kill-on-close job is also empty");
    }
}

/// The four variables a test's contained child needs on Windows, under their
/// canonical names. Windows variable names are case-insensitive, and a parent
/// may store `SystemRoot` as `SYSTEMROOT` (a Python- or MSYS-built
/// environment does): an exact-name filter then drops it, and Node aborts at
/// start (`ncrypto::CSPRNG`, exit 134) and the agent helper cannot open a
/// socket (W69/W80/W87, turn_limit x12 and u05).
#[cfg(test)]
pub(crate) const TEST_CHILD_ENV: [&str; 4] = ["SystemRoot", "WINDIR", "TEMP", "TMP"];
#[cfg(test)]
pub(crate) fn test_child_environment_from(vars: impl IntoIterator<Item = (String, String)>) -> std::collections::BTreeMap<String, String> {
    let vars: Vec<(String, String)> = vars.into_iter().collect();
    TEST_CHILD_ENV
        .iter()
        .filter_map(|canonical| {
            vars.iter()
                .find(|(name, _)| name.eq_ignore_ascii_case(canonical))
                .map(|(_, value)| ((*canonical).to_owned(), value.clone()))
        })
        .collect()
}
#[cfg(test)]
pub(crate) fn test_child_environment() -> std::collections::BTreeMap<String, String> {
    test_child_environment_from(std::env::vars())
}

//! Contained metadata and sign-in exchanges with input and both output streams.
use std::{io::{Read,Write},process::{Child,ChildStderr,ChildStdin,ChildStdout,Command,ExitStatus,Stdio},sync::{atomic::{AtomicBool,Ordering},mpsc},time::{Duration,Instant}};
use crate::bounded_probe::ProbeError;

pub struct ExchangeOutput {
    pub success:bool,
    pub status_code:Option<i32>,
    pub stdout:Vec<u8>,
    pub stderr:Vec<u8>,
}
impl std::fmt::Debug for ExchangeOutput {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {
        f.debug_struct("ExchangeOutput").field("success",&self.success)
            .field("stdout_bytes",&self.stdout.len()).field("stderr_bytes",&self.stderr.len()).finish()
    }
}

/// Child lifetime belongs to the exact native job/group, including sign-in.
pub struct OwnedProcess {
    child:Child,
    #[cfg(windows)]
    job:Option<crate::bounded_probe::windows::OwnedHandle>,
    #[cfg(unix)]
    group:libc::pid_t,
}
impl OwnedProcess {
    pub fn spawn(command:&mut Command)->Result<Self,ProbeError> {
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)] {
            use std::os::windows::{io::AsRawHandle,process::CommandExt};
            use windows_sys::Win32::System::{JobObjects::AssignProcessToJobObject,Threading::{CREATE_NO_WINDOW,CREATE_SUSPENDED}};
            let job=crate::bounded_probe::windows::job()?;
            command.creation_flags(CREATE_NO_WINDOW|CREATE_SUSPENDED);
            let mut child=command.spawn().map_err(|_|ProbeError::Spawn)?;
            // SAFETY: owned live handles; the child cannot run before attachment.
            if unsafe { AssignProcessToJobObject(job.raw(),child.as_raw_handle()) }==0 {
                let _=child.kill(); let _=child.wait(); return Err(ProbeError::Containment);
            }
            if let Err(error)=crate::bounded_probe::windows::resume_owned_child(&child) {
                drop(job); let _=child.wait(); return Err(error);
            }
            return Ok(Self{child,job:Some(job)});
        }
        #[cfg(unix)] {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
            let child=command.spawn().map_err(|_|ProbeError::Spawn)?;
            let group=libc::pid_t::try_from(child.id()).map_err(|_|ProbeError::Containment)?;
            return Ok(Self{child,group});
        }
        #[cfg(not(any(windows,unix)))] { Err(ProbeError::Unsupported) }
    }
    pub fn id(&self)->u32 { self.child.id() }
    pub fn take_stdin(&mut self)->Option<ChildStdin> { self.child.stdin.take() }
    pub fn take_stdout(&mut self)->Option<ChildStdout> { self.child.stdout.take() }
    pub fn take_stderr(&mut self)->Option<ChildStderr> { self.child.stderr.take() }
    pub fn try_wait(&mut self)->std::io::Result<Option<ExitStatus>> {
        #[cfg(unix)] {
            if self.group>0 {
                let mut info=std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
                // SAFETY: WNOWAIT retains the direct child's PID as group identity.
                let result=unsafe { libc::waitid(libc::P_PID,self.group as libc::id_t,info.as_mut_ptr(),libc::WEXITED|libc::WNOHANG|libc::WNOWAIT) };
                if result<0 { return Err(std::io::Error::last_os_error()); }
                // SAFETY: successful waitid initialized info; zero means still alive.
                if unsafe { info.assume_init().si_pid() }!=self.group { return Ok(None); }
                // SAFETY: our unreaped direct child still pins the positive PGID.
                unsafe { libc::kill(-self.group,libc::SIGKILL); }
                self.group=0;
            }
        }
        self.child.try_wait()
    }
    pub fn terminate(&mut self) {
        #[cfg(windows)] { drop(self.job.take()); }
        #[cfg(unix)] {
            if self.group>0 {
                // SAFETY: group was assigned before exec and its owner is unreaped.
                unsafe { libc::kill(-self.group,libc::SIGKILL); }
                self.group=0;
            }
        }
        let _=self.child.kill(); let _=self.child.wait();
    }
}
impl Drop for OwnedProcess { fn drop(&mut self) { self.terminate(); } }

enum Event { Data(bool,Vec<u8>), Closed, Io }

pub fn run_with_input(command:&mut Command,input:&[u8],timeout:Duration,max_output:usize,cancel:&AtomicBool)->Result<ExchangeOutput,ProbeError> {
    if cancel.load(Ordering::Acquire) { return Err(ProbeError::Cancelled); }
    let deadline=Instant::now().checked_add(timeout).ok_or(ProbeError::TimedOut)?;
    let mut process=OwnedProcess::spawn(command)?;
    let stdin=process.take_stdin().ok_or(ProbeError::Io)?;
    let stdout=process.take_stdout().ok_or(ProbeError::Io)?;
    let stderr=process.take_stderr().ok_or(ProbeError::Io)?;
    let (sender,receiver)=mpsc::sync_channel(4);
    let mut input=input.to_vec();
    let writer=std::thread::spawn(move||{
        let mut stdin=stdin; let _=stdin.write_all(&input); input.fill(0); drop(stdin);
    });
    fn reader<R:Read+Send+'static>(mut pipe:R,is_stderr:bool,sender:mpsc::SyncSender<Event>)->std::thread::JoinHandle<()> {
        std::thread::spawn(move||{
            let mut buffer=[0u8;4096];
            loop {
                match pipe.read(&mut buffer) {
                    Ok(0)=>{ let _=sender.send(Event::Closed); break; },
                    Ok(count)=>if sender.send(Event::Data(is_stderr,buffer[..count].to_vec())).is_err() { break; },
                    Err(error) if error.kind()==std::io::ErrorKind::Interrupted=>continue,
                    Err(_)=>{ let _=sender.send(Event::Io); break; },
                }
            }
        })
    }
    let out_reader=reader(stdout,false,sender.clone());
    let err_reader=reader(stderr,true,sender);
    let result=(||{
        let (mut out,mut err,mut closed)=(Vec::new(),Vec::new(),0);
        let mut status=None;
        loop {
            if cancel.load(Ordering::Acquire) { return Err(ProbeError::Cancelled); }
            if Instant::now()>=deadline { return Err(ProbeError::TimedOut); }
            match receiver.recv_timeout(Duration::from_millis(5)) {
                Ok(Event::Data(is_stderr,bytes))=>{
                    if bytes.len()>max_output.saturating_sub(out.len()+err.len()) { return Err(ProbeError::OutputLimit); }
                    if is_stderr { err.extend(bytes); } else { out.extend(bytes); }
                },
                Ok(Event::Closed)=>closed+=1,
                Ok(Event::Io)=>return Err(ProbeError::Io),
                Err(mpsc::RecvTimeoutError::Disconnected) if closed<2=>return Err(ProbeError::Io),
                Err(_)=>{},
            }
            if status.is_none() { status=process.try_wait().map_err(|_|ProbeError::Io)?; }
            if closed==2 {
                if let Some(status)=status { return Ok(ExchangeOutput{success:status.success(),status_code:status.code(),stdout:out,stderr:err}); }
            }
        }
    })();
    process.terminate(); drop(receiver);
    let _=writer.join(); let _=out_reader.join(); let _=err_reader.join();
    result
}

#[cfg(test)]
mod tests {
    include!(concat!(env!("CARGO_MANIFEST_DIR"),"/../../../../tests/adapters/fn2-process-supervisor.rs"));
}

use super::control_protocol::{
    valid_identity, ControlCommand, ControlRequest, CONTROL_VERSION, MAX_CONTROL_FRAME,
};
use super::control_supervisor::ControlSupervisor;
use std::{
    fs::File,
    io::{self, BufRead, Write},
    sync::Arc,
};

/// Own cloned handles; never close handles still owned by the C runtime.
/// The flag is set only when the parent spawned five inherited stdio pipes.
pub fn inherited_control_pipes() -> io::Result<Option<(File, File)>> {
    if std::env::var_os("CODEVALANCHE_COMPUTER_USE_CONTROL_PIPES").as_deref()
        != Some(std::ffi::OsStr::new("1"))
    {
        return Ok(None);
    }
    Ok(Some((clone_inherited(3)?, clone_inherited(4)?)))
}

#[cfg(windows)]
fn clone_inherited(fd: i32) -> io::Result<File> {
    use std::os::windows::io::BorrowedHandle;
    extern "C" {
        fn _get_osfhandle(fd: i32) -> isize;
    }
    // SAFETY: This FFI call passes only an integer, without Rust memory pointers. The launcher must have installed CRT descriptors 3/4; the environment flag does not prove that precondition. An invalid fd can invoke the CRT invalid-parameter handler before returning a sentinel.
    let raw = unsafe { _get_osfhandle(fd) };
    if raw == -1 || raw == -2 {
        return Err(io::Error::new(
            io::ErrorKind::NotConnected,
            "computer_use_control_pipe_missing",
        ));
    }
    // The CRT owns `raw`. Duplicate rather than transferring/double-closing it.
    // SAFETY: The CRT owns this checked inherited handle for the host lifetime; the temporary borrow is immediately duplicated and never closes the original.
    let handle = unsafe { BorrowedHandle::borrow_raw(raw as *mut std::ffi::c_void) };
    Ok(File::from(handle.try_clone_to_owned()?))
}

#[cfg(unix)]
fn clone_inherited(fd: i32) -> io::Result<File> {
    use std::os::fd::BorrowedFd;
    // SAFETY: This relies on the launcher contract that inherited descriptors 3/4 are valid and remain open during duplication. The environment opt-in does not validate that contract; this temporary borrow never takes ownership of the originals.
    let descriptor = unsafe { BorrowedFd::borrow_raw(fd) };
    Ok(File::from(descriptor.try_clone_to_owned()?))
}

/// Dedicated reader thread. It never calls the normal dispatcher. The caller
/// owns and joins this thread; dropping a JoinHandle is not a recovery path.
pub fn serve_control<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
    supervisor: Arc<ControlSupervisor>,
) -> io::Result<()> {
    struct OnExit(Arc<ControlSupervisor>);
    impl Drop for OnExit {
        fn drop(&mut self) {
            self.0.controller_lost();
        }
    }
    let _on_exit = OnExit(supervisor.clone());
    let mut nonce: Option<String> = None;
    let mut last_seq = 0;
    loop {
        let Some(line) = bounded_line(&mut reader)? else {
            return Ok(());
        };
        let request: ControlRequest = serde_json::from_slice(&line).map_err(|_| invalid())?;
        if request.protocol_version != CONTROL_VERSION
            || !valid_identity(&request.nonce)
            || request.control_seq == 0
            || request.control_seq > 9_007_199_254_740_991
            || request.control_seq <= last_seq
        {
            return Err(invalid());
        }
        let hello = matches!(request.command, ControlCommand::Hello);
        if hello {
            if nonce.is_some() || request.control_seq != 1 || request.host_boot_id.is_some() {
                return Err(invalid());
            }
            nonce = Some(request.nonce.clone());
        } else if nonce.as_deref() != Some(&request.nonce)
            || request.host_boot_id.as_deref() != Some(supervisor.boot_id())
        {
            return Err(invalid());
        }
        let mut response = match request.command {
            ControlCommand::Hello => {
                serde_json::json!({"type":"ready","independentControl":true,"ownedCleanup":true,"effectFrontier":true,"view":supervisor.view(&[])})
            }
            ControlCommand::Poll { receipt_seqs } => {
                if receipt_seqs.len() > 32 {
                    return Err(invalid());
                }
                serde_json::json!({"type":"snapshot","view":supervisor.view(&receipt_seqs)})
            }
            ControlCommand::Stop { request } => {
                let seq = request.control_seq;
                match supervisor.control(request) {
                    Ok(ack) => {
                        serde_json::json!({"type":"receipt","ack":ack,"view":supervisor.view(&[seq])})
                    }
                    Err(error) => {
                        serde_json::json!({"type":"error","error":error,"view":supervisor.view(&[])})
                    }
                }
            }
        };
        let object = response.as_object_mut().ok_or_else(invalid)?;
        object.insert("protocolVersion".into(), serde_json::json!(CONTROL_VERSION));
        object.insert("nonce".into(), serde_json::json!(request.nonce));
        object.insert("hostBootId".into(), serde_json::json!(supervisor.boot_id()));
        object.insert("controlSeq".into(), serde_json::json!(request.control_seq));
        last_seq = request.control_seq;
        serde_json::to_writer(&mut writer, &response)?;
        writer.write_all(b"\n")?;
        writer.flush()?;
    }
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "computer_use_control_invalid")
}
fn bounded_line(reader: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Err(invalid())
            };
        }
        let take = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(available.len(), |index| index + 1);
        if line.len() + take > MAX_CONTROL_FRAME {
            return Err(invalid());
        }
        let part = available.get(..take).ok_or_else(invalid)?;
        let done = part.last() == Some(&b'\n');
        line.extend_from_slice(part);
        reader.consume(take);
        if done {
            return Ok(Some(line));
        }
    }
}

/// Windows synchronous pipe I/O is canceled, then the actual thread is joined.
/// This is not TerminateThread: the reader unwinds normally and fences on exit.
/// Repeated cancellation closes the race where the thread has not entered its
/// next ReadFile yet. The supervisor never abandons an unjoined thread.
#[cfg(windows)]
pub struct ControlThread {
    thread: Option<std::thread::JoinHandle<io::Result<()>>>,
    ticker: Option<std::thread::JoinHandle<()>>,
    stopping: Arc<std::sync::atomic::AtomicBool>,
}
#[cfg(windows)]
impl ControlThread {
    pub fn start(
        reader: File,
        writer: File,
        supervisor: Arc<ControlSupervisor>,
    ) -> io::Result<Self> {
        supervisor.port().start_service().map_err(|error| {
            io::Error::other(format!("computer_use_cleanup_service:{:?}", error.code))
        })?;
        use std::sync::atomic::{AtomicBool, Ordering};
        struct Reader {
            file: File,
            stopping: Arc<AtomicBool>,
        }
        impl io::Read for Reader {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                if self.stopping.load(Ordering::SeqCst) {
                    return Ok(0);
                }
                io::Read::read(&mut self.file, buffer)
            }
        }
        let stopping = Arc::new(AtomicBool::new(false));
        let input = Reader {
            file: reader,
            stopping: stopping.clone(),
        };
        let scheduler = supervisor.clone();
        let thread = std::thread::Builder::new()
            .name("computer-use-control".into())
            .spawn(move || serve_control(io::BufReader::new(input), writer, supervisor))?;
        let mut owned = Self {
            thread: Some(thread),
            ticker: None,
            stopping,
        };
        let scheduler_stop = owned.stopping.clone();
        owned.ticker = Some(
            std::thread::Builder::new()
                .name("computer-use-control-tick".into())
                .spawn(move || {
                    while !scheduler_stop.load(Ordering::SeqCst) {
                        scheduler.tick();
                        std::thread::park_timeout(std::time::Duration::from_millis(100));
                    }
                })?,
        );
        Ok(owned)
    }
    pub fn finish(&mut self) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use std::sync::atomic::Ordering;
        #[link(name = "kernel32")]
        extern "system" {
            fn CancelSynchronousIo(thread: *mut std::ffi::c_void) -> i32;
        }
        self.stopping.store(true, Ordering::SeqCst);
        if let Some(ticker) = self.ticker.take() {
            ticker.thread().unpark();
            let _ = ticker.join();
        }
        let Some(thread) = self.thread.take() else {
            return Ok(());
        };
        while !thread.is_finished() {
            // SAFETY: The JoinHandle keeps this thread HANDLE alive; CancelSynchronousIo requests normal I/O cancellation and does not close or terminate the thread.
            unsafe {
                CancelSynchronousIo(thread.as_raw_handle());
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        match thread.join() {
            Ok(Ok(())) => Ok(()),
            // ERROR_OPERATION_ABORTED is expected only after our close request.
            Ok(Err(error)) if error.raw_os_error() == Some(995) => Ok(()),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(io::Error::other("computer_use_control_thread_panicked")),
        }
    }
}
#[cfg(windows)]
impl Drop for ControlThread {
    fn drop(&mut self) {
        let _ = self.finish();
    }
}

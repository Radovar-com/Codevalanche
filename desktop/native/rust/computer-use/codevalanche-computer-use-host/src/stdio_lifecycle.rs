// Main owns the dispatcher and its periodic maintenance; control owns no SDK lock.
use super::control_supervisor::ControlSupervisor;
use super::{ComputerUseBackend, ComputerUseHost};
use std::{
    fmt,
    io::{self, BufRead, Write},
    sync::Arc,
};
#[derive(Debug)]
pub struct ShutdownReceipt;
#[derive(Debug)]
pub struct LifecycleError {
    pub error: io::Error,
    pub cleanup: ShutdownReceipt,
}
impl fmt::Display for LifecycleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "computer_use_stdio_transport_failed:{};cleanup={:?}",
            self.error, self.cleanup
        )
    }
}
pub fn run_stdio_lifecycle<R: BufRead + Send + 'static, W: Write, B: ComputerUseBackend>(
    reader: R,
    mut writer: W,
    host: &mut ComputerUseHost<B>,
    supervisor: Option<Arc<ControlSupervisor>>,
) -> Result<ShutdownReceipt, LifecycleError> {
    #[cfg(windows)]
    let transport = run_scheduled(reader, &mut writer, host, supervisor.as_ref());
    #[cfg(not(windows))]
    let transport = crate::native_host::run_ndjson_with_emergency_stop(reader, &mut writer, host);
    if let Some(control) = &supervisor {
        control.controller_lost();
    }
    let mut reported = false;
    // EOF/errors retain custody. Only actual fallible native cleanup and host
    // owner finalization release the lease; a worker/process exit is no proof.
    loop {
        host.poll_emergency_stop();
        match host.try_shutdown() {
            Ok(()) => {
                return transport
                    .map(|()| ShutdownReceipt)
                    .map_err(|error| LifecycleError {
                        error,
                        cleanup: ShutdownReceipt,
                    })
            }
            Err(error) => {
                if !reported {
                    let _ = writeln!(std::io::stderr().lock(), "computer_use_owned_input_cleanup_unconfirmed:supervisor_retains_owner:{:?}",error.code);
                    reported = true;
                }
                if let Some(control) = &supervisor {
                    control.tick();
                }
                std::thread::park_timeout(std::time::Duration::from_millis(100));
            }
        }
    }
}
#[cfg(windows)]
fn run_scheduled<R: BufRead + Send + 'static, W: Write, B: ComputerUseBackend>(
    mut reader: R,
    writer: &mut W,
    host: &mut ComputerUseHost<B>,
    supervisor: Option<&Arc<ControlSupervisor>>,
) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use std::sync::{
        atomic::{AtomicBool, Ordering::SeqCst},
        mpsc,
    };
    let stopping = Arc::new(AtomicBool::new(false));
    let reader_stop = stopping.clone();
    let (tx, rx) = mpsc::sync_channel::<io::Result<Option<String>>>(16);
    let reader_control = supervisor.cloned();
    let input = std::thread::Builder::new()
        .name("computer-use-request-reader".into())
        .spawn(move || {
            while !reader_stop.load(SeqCst) {
                let item = crate::native_host::read_request_line(&mut reader);
                let finished = !matches!(&item, Ok(Some(_)));
                // EOF/error is owner loss even while the dispatcher is blocked.
                // Fence through the same authority BEFORE a possibly full queue.
                if finished {
                    if let Some(control) = &reader_control {
                        control.controller_lost();
                    }
                }
                if tx.send(item).is_err() || finished {
                    break;
                }
            }
        })?;
    let result = (|| {
        loop {
            // This is the actual main-thread maintenance call, including idle
            // and continuous prequeued traffic. Sol09 owns its finalizer logic.
            host.poll_emergency_stop();
            crate::native_host::write_host_events(writer, host)?;
            if let Some(control) = supervisor {
                control.tick();
            }
            let line = match rx.recv_timeout(std::time::Duration::from_millis(40)) {
                Ok(Ok(Some(line))) => line,
                Ok(Ok(None)) | Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
                Ok(Err(error)) => return Err(error),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
            };
            let shutdown = serde_json::from_str::<
                codevalanche_computer_use_protocol::RequestEnvelope,
            >(&line)
            .is_ok_and(|request| {
                request.protocol_version == codevalanche_computer_use_protocol::PROTOCOL_VERSION
                    && matches!(
                        request.request,
                        codevalanche_computer_use_protocol::ComputerUseRequest::Shutdown
                    )
            });
            if let Some(control) = supervisor {
                control.worker_started();
            }
            // Reuse the real policy dispatcher; no parallel request implementation.
            let dispatched =
                crate::native_host::run_ndjson(io::Cursor::new(line), &mut *writer, host);
            if let Some(control) = supervisor {
                control.worker_finished();
            }
            dispatched?;
            if shutdown {
                return Ok(());
            }
        }
    })();
    drop(rx);
    stopping.store(true, SeqCst);
    #[link(name = "kernel32")]
    extern "system" {
        fn CancelSynchronousIo(thread: *mut std::ffi::c_void) -> i32;
    }
    while !input.is_finished() {
        // SAFETY: The JoinHandle keeps the target thread handle open for cancellation; CancelSynchronousIo does not close it or terminate the thread.
        unsafe {
            CancelSynchronousIo(input.as_raw_handle());
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    if input.join().is_err() {
        return Err(io::Error::other("computer_use_reader_panicked"));
    }
    result
}
#[cfg(all(test, windows))]
#[expect(
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
mod eof_owner_loss_tests {
    // Stdin EOF is controller loss. It must fence through the same native
    // authority even while the dispatcher is still blocked in a backend call.
    use super::*;
    use crate::native_host::{
        BackendObservation, ComputerUseGrantStore, NativeControl, OwnedInputCleanup,
    };
    use codevalanche_computer_use_protocol::*;
    use std::sync::{Condvar, Mutex};
    use std::time::{Duration, Instant};

    // (entered, released)
    type Gate = Arc<(Mutex<(bool, bool)>, Condvar)>;

    struct BlockingHelloBackend {
        gate: Gate,
    }
    impl ComputerUseBackend for BlockingHelloBackend {
        fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
            let (lock, signal) = &*self.gate;
            let mut state = lock.lock().unwrap();
            state.0 = true;
            signal.notify_all();
            let deadline = Instant::now() + Duration::from_secs(20);
            while !state.1 && Instant::now() < deadline {
                state = signal
                    .wait_timeout(state, Duration::from_millis(20))
                    .unwrap()
                    .0;
            }
            Ok(CapabilitySnapshot {
                platform: ComputerUsePlatform::Windows,
                capture: false,
                accessibility: false,
                input: false,
                global_escape: false,
                screen_recording_permission: PermissionStatus::NotRequired,
                accessibility_permission: PermissionStatus::NotRequired,
            })
        }
        fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
            Ok(vec![])
        }
        fn list_windows(&mut self, _: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
            Ok(vec![])
        }
        fn launch_app(&mut self, _: &str) -> Result<(), ComputerUseError> {
            Ok(())
        }
        fn observe(&mut self, _: &Target) -> Result<BackendObservation, ComputerUseError> {
            Err(ComputerUseError::new(
                ComputerUseErrorCode::Unavailable,
                "not used",
                false,
            ))
        }
        fn act(&mut self, _: &Target, _: &ComputerUseAction) -> Result<(), ComputerUseError> {
            Err(ComputerUseError::new(
                ComputerUseErrorCode::Unavailable,
                "not used",
                false,
            ))
        }
        fn release_inputs(&mut self) {}
    }

    #[test]
    fn stdin_eof_fences_admission_while_the_dispatcher_is_blocked() {
        let directory = tempfile::tempdir().unwrap();
        let gate: Gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let port = NativeControl::new("eof-owner-loss-boot".into(), || OwnedInputCleanup::Complete);
        let observer = port.clone();
        let supervisor = ControlSupervisor::new(port.clone());
        let backend = BlockingHelloBackend { gate: gate.clone() };
        let grants = ComputerUseGrantStore::empty(directory.path().join("app-rules.json"));
        let lease_root = directory.path().join("lease");
        let line = format!(
            "{}\n",
            serde_json::to_string(&RequestEnvelope {
                protocol_version: PROTOCOL_VERSION.to_owned(),
                request_id: "request-hello".to_owned(),
                run_id: "run-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                request: ComputerUseRequest::Hello,
            })
            .unwrap()
        );
        let worker = std::thread::spawn(move || {
            let mut host = ComputerUseHost::new(backend, grants)
                .with_control_port(port)
                .with_lease_root(lease_root);
            let mut output = Vec::new();
            let result = run_stdio_lifecycle(
                io::Cursor::new(line.into_bytes()),
                &mut output,
                &mut host,
                Some(supervisor),
            );
            (result.is_ok(), output)
        });
        {
            let (lock, signal) = &*gate;
            let mut state = lock.lock().unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            while !state.0 && Instant::now() < deadline {
                state = signal
                    .wait_timeout(state, Duration::from_millis(20))
                    .unwrap()
                    .0;
            }
            assert!(
                state.0,
                "dispatcher never entered the blocking backend call"
            );
        }
        // The reader has already consumed EOF (the input is one line). The
        // dispatcher is still blocked, so only the reader can signal the loss.
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut fenced_while_blocked = false;
        while Instant::now() < deadline {
            if observer.snapshot().admission_closed {
                fenced_while_blocked = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        {
            let (lock, signal) = &*gate;
            lock.lock().unwrap().1 = true;
            signal.notify_all();
        }
        let (clean_exit, output) = worker.join().expect("lifecycle thread");
        assert!(
            fenced_while_blocked,
            "stdin EOF left admission open while the dispatcher was blocked"
        );
        assert!(observer.snapshot().admission_closed);
        assert!(
            clean_exit,
            "healthy EOF without owned input returns a receipt"
        );
        let output = String::from_utf8(output).unwrap();
        assert!(
            output.contains("request-hello"),
            "the request read before EOF is still answered: {output}"
        );
    }
}

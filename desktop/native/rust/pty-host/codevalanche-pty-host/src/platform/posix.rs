//! POSIX PTY client. Each session lives in a separate guardian process: closing
//! this process's IPC pipe (including SIGKILL) makes that guardian collect and
//! reap its shell. Descendants that deliberately escape the session/process
//! group are not covered by the Windows Job Object containment guarantee.

mod guardian;

use crate::registry::{ManagedSession, SessionStatsView};
use crate::ring::BoundedOutputRing;
use codevalanche_pty_protocol::{
    base64, ClientMessage, ErrorCode, HostMessage, MAX_OUTPUT_CHUNK_BYTES, MAX_SESSION_BUFFER_BYTES,
};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

pub type FrameSink = Arc<dyn Fn(HostMessage) + Send + Sync>;
#[derive(Debug, PartialEq, Eq)]
pub enum SpawnError {
    Spawn,
    Containment,
}

pub fn prepare_host_lifetime() -> Option<()> {
    Some(())
}

pub fn run_session_helper() -> bool {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--posix-pty-group-pin"))
    {
        // The group pin is itself leased to the guardian's pipe. A killed
        // guardian cannot strand a pin helper in the user's terminal.
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        std::process::exit(0);
    }
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new("--posix-pty-session")) {
        return false;
    }
    let code = if guardian::run().is_ok() { 0 } else { 2 };
    std::process::exit(code)
}

pub fn environment_entries_are_valid(env: &[(String, String)]) -> bool {
    let mut names = std::collections::HashSet::new();
    env.iter().all(|(name, value)| {
        !name.is_empty()
            && !name.contains(['=', '\0'])
            && !value.contains('\0')
            && names.insert(name)
    })
}

pub struct PtySession {
    id: String,
    pid: u32,
    input: Mutex<Option<ChildStdin>>,
    guardian: Mutex<Option<Child>>,
    alive: AtomicBool,
    cleanup_confirmed: AtomicBool,
    closed: AtomicBool,
    ring: Mutex<BoundedOutputRing>,
    next: AtomicU64,
    replies: Mutex<HashMap<u64, mpsc::Sender<Option<u32>>>>,
}

impl PtySession {
    fn request(&self, build: impl FnOnce(u64) -> ClientMessage) -> Option<u32> {
        if !self.is_alive() {
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sent, received) = mpsc::channel();
        self.replies.lock().ok()?.insert(id, sent);
        let sent = self.input.lock().ok()?.as_mut().is_some_and(|input| {
            serde_json::to_writer(&mut *input, &build(id)).is_ok()
                && writeln!(input).is_ok()
                && input.flush().is_ok()
        });
        let result = if sent {
            received.recv_timeout(Duration::from_secs(2)).ok().flatten()
        } else {
            None
        };
        if let Ok(mut replies) = self.replies.lock() {
            replies.remove(&id);
        }
        result
    }
}

pub fn spawn(
    id: String,
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    cols: u16,
    rows: u16,
    env: &[(String, String)],
    sink: FrameSink,
) -> Result<Arc<PtySession>, SpawnError> {
    let mut guardian = Command::new(std::env::current_exe().map_err(|_| SpawnError::Spawn)?)
        .arg("--posix-pty-session")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| SpawnError::Spawn)?;
    let result = (|| {
        let mut input = guardian.stdin.take().ok_or(SpawnError::Spawn)?;
        let open = ClientMessage::Open {
            id: 0,
            command: command.to_owned(),
            args: args.to_vec(),
            cwd: cwd.map(str::to_owned),
            cols,
            rows,
            env: env.to_vec(),
        };
        serde_json::to_writer(&mut input, &open).map_err(|_| SpawnError::Spawn)?;
        writeln!(input).map_err(|_| SpawnError::Spawn)?;
        input.flush().map_err(|_| SpawnError::Spawn)?;
        let output = guardian.stdout.take().ok_or(SpawnError::Spawn)?;
        // The helper's initial reply is bounded by a fixed Opened frame. A
        // channel deadline keeps a stalled helper from hanging an open request.
        let (sent, received) = mpsc::channel();
        std::thread::spawn(move || {
            let mut output = BufReader::new(output);
            let mut first = String::new();
            let result = output
                .read_line(&mut first)
                .ok()
                .and_then(|_| serde_json::from_str::<HostMessage>(&first).ok());
            let _ = sent.send((result, output));
        });
        let (first, output) = received
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| SpawnError::Spawn)?;
        let pid = match first {
            Some(HostMessage::Opened { pid, .. }) => pid,
            _ => return Err(SpawnError::Spawn),
        };
        Ok((input, output, pid))
    })();
    let (input, output, pid) = match result {
        Ok(value) => value,
        Err(error) => {
            let _ = guardian.kill();
            let _ = guardian.wait();
            return Err(error);
        }
    };
    let session = Arc::new(PtySession {
        id: id.clone(),
        pid,
        input: Mutex::new(Some(input)),
        guardian: Mutex::new(Some(guardian)),
        alive: AtomicBool::new(true),
        cleanup_confirmed: AtomicBool::new(false),
        closed: AtomicBool::new(false),
        ring: Mutex::new(BoundedOutputRing::new(MAX_SESSION_BUFFER_BYTES)),
        next: AtomicU64::new(1),
        replies: Mutex::new(HashMap::new()),
    });
    let reader_session = Arc::clone(&session);
    let (exit_sent, exit_received) = mpsc::channel();
    std::thread::spawn(move || {
        let mut exit_code = None;
        let mut cleanup_confirmed = false;
        for line in output.lines().map_while(Result::ok) {
            let Ok(message) = serde_json::from_str::<HostMessage>(&line) else {
                break;
            };
            match message {
                HostMessage::Output { data_base64, .. } => {
                    if let Some(bytes) = base64::decode(&data_base64) {
                        if let Ok(mut ring) = reader_session.ring.lock() {
                            ring.push(&bytes);
                        }
                    }
                }
                HostMessage::Ack { id } => {
                    if let Ok(mut replies) = reader_session.replies.lock() {
                        if let Some(sent) = replies.remove(&id) {
                            let _ = sent.send(Some(0));
                        }
                    }
                }
                HostMessage::Terminated { id, terminated, .. } => {
                    if let Ok(mut replies) = reader_session.replies.lock() {
                        if let Some(sent) = replies.remove(&id) {
                            let _ = sent.send(Some(terminated));
                        }
                    }
                }
                HostMessage::Error { id: Some(id), .. } => {
                    if let Ok(mut replies) = reader_session.replies.lock() {
                        if let Some(sent) = replies.remove(&id) {
                            let _ = sent.send(None);
                        }
                    }
                }
                HostMessage::Closed { id: 0, .. } => cleanup_confirmed = true,
                HostMessage::Exited {
                    exit_code: code, ..
                } => {
                    exit_code = code;
                    break;
                }
                _ => {}
            }
        }
        let guardian_reaped = reader_session
            .guardian
            .lock()
            .ok()
            .and_then(|mut child| child.take())
            .is_some_and(|mut child| child.wait().is_ok());
        let settled = cleanup_confirmed && guardian_reaped;
        reader_session
            .cleanup_confirmed
            .store(settled, Ordering::Release);
        reader_session.alive.store(false, Ordering::Release);
        let _ = exit_sent.send((exit_code, settled));
    });
    let emitter = Arc::clone(&session);
    std::thread::spawn(move || {
        let mut seq = 0;
        let mut exit = None;
        loop {
            let chunk = emitter
                .ring
                .lock()
                .ok()
                .and_then(|mut ring| ring.drain(MAX_OUTPUT_CHUNK_BYTES));
            if let Some(chunk) = chunk {
                sink(HostMessage::Output {
                    session_id: id.clone(),
                    seq,
                    data_base64: base64::encode(&chunk.data),
                    dropped_before: chunk.dropped_before,
                });
                seq += 1;
                continue;
            }
            if let Some((code, settled)) = exit {
                sink(if settled {
                    HostMessage::Exited {
                        session_id: id,
                        exit_code: code,
                    }
                } else {
                    HostMessage::Error {
                        code: ErrorCode::TerminateFailed,
                        id: None,
                        session_id: Some(id),
                    }
                });
                break;
            }
            if let Ok(code) = exit_received.try_recv() {
                exit = Some(code);
                continue;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    Ok(session)
}

impl ManagedSession for PtySession {
    fn session_id(&self) -> &str {
        &self.id
    }
    fn pid(&self) -> u32 {
        self.pid
    }
    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && !self.closed.load(Ordering::Acquire)
    }
    fn write_bytes(&self, bytes: &[u8]) -> bool {
        self.request(|id| ClientMessage::Write {
            id,
            session_id: self.id.clone(),
            data_base64: base64::encode(bytes),
        })
        .is_some()
    }
    fn resize(&self, cols: u16, rows: u16) -> bool {
        self.request(|id| ClientMessage::Resize {
            id,
            session_id: self.id.clone(),
            cols,
            rows,
        })
        .is_some()
    }
    fn interrupt(&self) -> bool {
        self.request(|id| ClientMessage::Interrupt {
            id,
            session_id: self.id.clone(),
        })
        .is_some()
    }
    fn terminate_foreground(&self) -> Option<u32> {
        self.request(|id| ClientMessage::Terminate {
            id,
            session_id: self.id.clone(),
        })
    }
    fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut input) = self.input.lock() {
            input.take();
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while self.alive.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    fn close_has_settled(&self) -> bool {
        self.cleanup_confirmed.load(Ordering::Acquire)
    }
    fn stats(&self) -> SessionStatsView {
        let ring = self
            .ring
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        SessionStatsView {
            alive: self.is_alive(),
            total_bytes_from_child: ring.total_bytes(),
            delivered_bytes: ring.delivered_bytes(),
            dropped_bytes: ring.dropped_bytes(),
            buffered_bytes: ring.buffered_bytes() as u64,
            peak_buffered_bytes: ring.peak_buffered_bytes() as u64,
            buffer_capacity_bytes: ring.capacity() as u64,
        }
    }
}

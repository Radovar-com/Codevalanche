//! Interactive stdio through a private helper inside the existing supervisor's
//! kill-on-close Job. The helper never grants process control outside that Job.
pub mod delete_scope;
pub mod codex_delete_guard;
pub mod heavy_commands;
pub mod known_text;
use rand::RngCore;
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering},
        mpsc, Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};
const MAX_FRAME: usize = 8 * 1024 * 1024;
/// The relay reads stdout and stderr in fixed chunks. Its control frames and
/// the owner's stdin are separate protocols with their own larger allowance.
pub const OUTPUT_CHUNK: usize = 16 * 1024;
const HELD_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const HELD_OUTPUT_FRAMES: usize = 4096;
/// n10 NATIV / B2-stop3: the owner asks the helper to end its direct child
/// only (`AgentProcess::end_direct_child`). Accepted only on a retained
/// containment.
pub const END_DIRECT_CHILD: u8 = 6;
const HANDSHAKE: Duration = Duration::from_secs(15);
/// How long a captured spawn may take before the host acknowledges it. The
/// host prepares the turn first (custody, the undo snapshot, which stops on
/// its own after 15 s, the write-safety baseline), so on a large folder or a
/// busy machine this legitimately exceeds HANDSHAKE; a shorter wait failed the
/// turn as `claude_spawn_failed` while the host was still getting ready.
const START_ACK: Duration = Duration::from_secs(120);
pub use codevalanche_platform::bounded_probe::{ProbeError, ProbeOutput};
/// Host implementation must acknowledge only a captured spawn_backend_process
/// transaction. Successful/cancelled return requires job-empty and drained EOF.
pub trait HelperRunner: Send + Sync + 'static {
    fn run(
        &self,
        command: &mut std::process::Command,
        timeout: Duration,
        max_output: usize,
        cancel: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError>;
}
pub trait SetupGuard: Send {}
impl<T: Send> SetupGuard for T {}
pub type BeforeSetup = Box<dyn FnOnce() -> io::Result<Box<dyn SetupGuard>> + Send>;
#[derive(serde::Serialize, serde::Deserialize)]
pub struct Launch {
    pub helper: PathBuf,
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}
#[derive(Debug)]
pub enum ProcessEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Exit(i32),
}

type TurnReply = (u32, u32);
type TurnReplySlot = Mutex<Option<(u64, mpsc::SyncSender<TurnReply>)>>;

/// Only the socket reader owns the slot. An outstanding wait keeps the
/// receiver but lets reader exit disconnect it.
struct TurnReplyWait<'a> {
    slot: &'a Weak<TurnReplySlot>,
    reply: mpsc::Receiver<TurnReply>,
}

impl<'a> TurnReplyWait<'a> {
    fn new(slot: &'a Weak<TurnReplySlot>, request: u64) -> Self {
        let (send, reply) = mpsc::sync_channel(1);
        if let Some(active) = slot.upgrade() {
            *active.lock().unwrap_or_else(|e| e.into_inner()) = Some((request, send));
        } else {
            drop(send);
        }
        Self { slot, reply }
    }
}

impl Drop for TurnReplyWait<'_> {
    fn drop(&mut self) {
        if let Some(active) = self.slot.upgrade() {
            // turn_answer takes &mut self, so only this wait can own the slot.
            *active.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
    }
}

/// One random capability for one loopback connection. The process-supervisor
/// remains the platform containment authority.
pub struct AgentProcess {
    socket: Arc<TcpStream>,
    events: mpsc::Receiver<io::Result<ProcessEvent>>,
    cancel: Arc<AtomicBool>,
    supervised: Option<
        thread::JoinHandle<
            Result<
                codevalanche_platform::bounded_probe::ProbeOutput,
                codevalanche_platform::bounded_probe::ProbeError,
            >,
        >,
    >,
    reader: Option<thread::JoinHandle<()>>,
    closed: bool,
    direct_child_exit: Arc<AtomicI64>,
    /// The helper keeps its containment after the CLI exits (a retained CLI):
    /// only then does it answer for one turn's processes (S4).
    retains: bool,
    turn_replies: Weak<TurnReplySlot>,
    /// S37-01: ordinary output read while a turn request waited for its
    /// answer, handed out first, in order.
    pending: std::collections::VecDeque<io::Result<ProcessEvent>>,
    /// S37-02: the number of the last turn request sent.
    turn_request: u64,
    /// DRUM-ZI: the ports the Job's members listen on, as the helper last said.
    listening: Arc<Mutex<Vec<listening_ports::Listening>>>,
}
impl AgentProcess {
    pub fn spawn(launch: Launch) -> io::Result<Self> {
        Self::spawn_inner(launch, None, false, false)
    }
    /// Standalone contained owner variant for native tools that keep custody
    /// of their process until the surrounding conversation is stopped.
    pub fn spawn_retaining_children(launch: Launch) -> io::Result<Self> {
        Self::spawn_inner(launch, None, true, true)
    }
    /// Required captured host runner; no fallback supervisor is used on this path.
    pub fn spawn_with_helper_runner(
        launch: Launch,
        runner: Arc<dyn HelperRunner>,
        before_setup: BeforeSetup,
    ) -> io::Result<Self> {
        Self::spawn_inner(launch, Some((runner, before_setup)), false, false)
    }
    /// Opt-in scoped composition for consumers that distinguish direct-child
    /// exit from pipe EOF. The helper must negotiate the extension explicitly;
    /// ordinary constructors retain their original setup and event wire.
    pub fn spawn_with_helper_runner_observing_child_exit(
        launch: Launch,
        runner: Arc<dyn HelperRunner>,
        before_setup: BeforeSetup,
    ) -> io::Result<Self> {
        Self::spawn_inner(launch, Some((runner, before_setup)), true, false)
    }
    /// Keep the containing helper alive after a successful or failed direct
    /// child exit. Descendants remain owned by its original kill-on-close Job.
    pub fn spawn_with_helper_runner_retaining_children(
        launch: Launch,
        runner: Arc<dyn HelperRunner>,
        before_setup: BeforeSetup,
    ) -> io::Result<Self> {
        Self::spawn_inner(launch, Some((runner, before_setup)), true, true)
    }
    /// Observed native direct-child status, not containment-closure proof.
    pub fn child_exit_code(&self) -> Option<i32> {
        i32::try_from(self.direct_child_exit.load(Ordering::Acquire)).ok()
    }
    fn spawn_inner(
        launch: Launch,
        scoped: Option<(Arc<dyn HelperRunner>, BeforeSetup)>,
        observe_direct_child_exit: bool,
        retain_containment_after_exit: bool,
    ) -> io::Result<Self> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let mut token = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut token);
        let token_hex: String = token.iter().map(|b| format!("{b:02x}")).collect();
        let mut command = std::process::Command::new(&launch.helper);
        command
            .arg("--agent-stdio")
            .arg(listener.local_addr()?.port().to_string())
            .arg(&token_hex);
        let (runner, before_setup) = match scoped {
            Some((runner, gate)) => {
                command
                    .current_dir(&launch.cwd)
                    .env_clear()
                    .envs(&launch.env);
                (Some(runner), Some(gate))
            }
            None => (None, None),
        };
        let (started, start_ack) = mpsc::sync_channel(1);
        let cancel = Arc::new(AtomicBool::new(false));
        let probe_cancel = cancel.clone();
        let supervised = thread::spawn(move || {
            if let Some(runner) = runner {
                return runner.run(
                    &mut command,
                    Duration::from_secs(100 * 365 * 24 * 3600),
                    1024,
                    &probe_cancel,
                    started,
                );
            }
            // The existing bounded API requires a representable administrative
            // lifetime; it is unrelated to turn time or a startup deadline.
            codevalanche_platform::bounded_probe::run(
                &mut command,
                Duration::from_secs(100 * 365 * 24 * 3600),
                1024,
                &probe_cancel,
            )
        });
        if before_setup.is_some() {
            match start_ack.recv_timeout(START_ACK) {
                Ok(Ok(())) => {}
                _ => {
                    return Err(abandon_start(&cancel, supervised, io::Error::other(
                        "captured helper start was not acknowledged",
                    )));
                }
            }
        }
        let connect = || -> io::Result<TcpStream> {
            let deadline = Instant::now() + HANDSHAKE;
            loop {
                if supervised.is_finished() {
                    return Err(io::Error::other("contained helper exited during handshake"));
                }
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "contained helper handshake",
                    ));
                }
                match listener.accept() {
                    Ok((mut socket, peer)) if peer.ip().is_loopback() => {
                        socket.set_nonblocking(false)?;
                        socket.set_read_timeout(Some(Duration::from_millis(250)))?;
                        let mut supplied = [0u8; 32];
                        if socket.read_exact(&mut supplied).is_ok()
                            && constant_time_eq(&token, &supplied)
                        {
                            socket.set_read_timeout(None)?;
                            socket.set_nodelay(true)?;
                            return Ok(socket);
                        }
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => return Err(e),
                }
            }
        };
        let mut socket = match connect() {
            Ok(s) => s,
            Err(e) => {
                return Err(abandon_start(&cancel, supervised, e));
            }
        };
        let setup = (|| {
            let mut setup = serde_json::to_value(&launch).map_err(io::Error::other)?;
            if observe_direct_child_exit {
                setup["observeDirectChildExit"] = serde_json::Value::Bool(true);
                if retain_containment_after_exit {
                    setup["retainContainmentAfterExit"] = serde_json::Value::Bool(true);
                }
            }
            setup[listening_ports::SETUP_KEY] = serde_json::Value::Bool(true);
            let bytes = serde_json::to_vec(&setup).map_err(io::Error::other)?;
            let _guard = match before_setup {
                Some(gate) => Some(gate()?),
                None => None,
            };
            write_frame(&mut socket, 0, &bytes)
        })();
        if let Err(e) = setup {
            return Err(abandon_start(&cancel, supervised, e));
        }
        // Every failure after the helper started stops it and waits for its
        // supervisor: a spawn error never leaves a process behind.
        macro_rules! stop_on_error {
            ($result:expr) => {
                match $result {
                    Ok(value) => value,
                    Err(error) => {
                        return Err(abandon_start(&cancel, supervised, error));
                    }
                }
            };
        }
        stop_on_error!(socket.set_read_timeout(Some(HANDSHAKE)));
        let ready = read_frame(&mut socket);
        stop_on_error!(socket.set_read_timeout(None));
        match ready {
            Ok((0, bytes))
                if bytes
                    == if observe_direct_child_exit {
                        if retain_containment_after_exit { b"ready-child-exit-retain-v1".as_slice() }
                        else { b"ready-child-exit-v1".as_slice() }
                    } else {
                        b"ready".as_slice()
                    } => {}
            _ => {
                return Err(abandon_start(&cancel, supervised, io::Error::other("contained target failed to start")));
            }
        }
        let socket = Arc::new(socket);
        let listening = listening_ports::register(&launch.cwd);
        let (events, turn_replies, reader, direct_child_exit) =
            spawn_reader(socket.clone(), observe_direct_child_exit, retain_containment_after_exit, listening.clone());
        Ok(Self {
            socket,
            events,
            cancel,
            supervised: Some(supervised),
            reader: Some(reader),
            closed: false,
            direct_child_exit,
            retains: retain_containment_after_exit,
            turn_replies,
            pending: std::collections::VecDeque::new(),
            turn_request: 0,
            listening,
        })
    }
    /// S4: the processes of one turn of a retained CLI: the members of the
    /// helper's Job created at or after `began.since` (`turn_processes::clock`),
    /// other than the helper and the CLI, counted (never ended: n10 NATIV).
    /// Returns `(ended, left)` (`ended` is always 0), or `None` when the
    /// helper cannot say (no retained containment, no answer within `wait`).
    pub fn turn_processes(
        &mut self,
        began: turn_processes::TurnBegan,
        wait: Duration,
    ) -> io::Result<Option<(u32, u32)>> {
        Ok(self
            .turn_answer(began, wait)?
            .filter(|(_, left)| *left != turn_processes::UNKNOWN))
    }
    /// The helper's answer to this request as it gave it (`UNKNOWN`
    /// included), or `None` when no answer to THIS request came within `wait`.
    /// S37-01: make room for a reply behind ordinary output. If even the
    /// bounded reserve fills, yield to normal reading (unknown count).
    /// S37-02: the request
    /// carries a number the helper echoes; a late answer to an earlier
    /// request is discarded, never taken for this one.
    pub fn turn_answer(
        &mut self,
        began: turn_processes::TurnBegan,
        wait: Duration,
    ) -> io::Result<Option<(u32, u32)>> {
        if !self.retains || self.closed {
            return Ok(None);
        }
        // RV2 N2: the time the request takes to go out counts too.
        let deadline = Instant::now() + wait;
        self.turn_request = self.turn_request.wrapping_add(1);
        let id = self.turn_request;
        let reply_wait = TurnReplyWait::new(&self.turn_replies, id);
        write_frame_to(&mut self.socket.as_ref(), turn_processes::FRAME, &turn_processes::numbered_request(began, id))?;
        let mut held = self.pending.iter().map(frame_bytes).sum::<usize>();
        loop {
            // The producer may never go idle. Check time and capacity before
            // taking a frame, including on repeated calls without a read.
            while self.pending.len() < HELD_OUTPUT_FRAMES
                && held <= HELD_OUTPUT_BYTES - OUTPUT_CHUNK
                && Instant::now() < deadline
            {
                let Ok(frame) = self.events.try_recv() else { break };
                let before = held;
                held += frame_bytes(&frame);
                if crosses_trace_mark(before, held) {
                    eprintln!("codevalanche-agent-process: {held} bytes of output held while a turn request waits");
                }
                self.pending.push_back(frame);
            }
            if self.pending.len() >= HELD_OUTPUT_FRAMES || held > HELD_OUTPUT_BYTES - OUTPUT_CHUNK {
                // The caller is the only consumer. Waiting while full cannot
                // unblock the reader. A matching reply may already be ready.
                return Ok(reply_wait.reply.try_recv().ok());
            }
            let left = deadline.saturating_duration_since(Instant::now());
            match reply_wait.reply.recv_timeout(left.min(Duration::from_millis(2))) {
                Ok(answer) => return Ok(Some(answer)),
                Err(mpsc::RecvTimeoutError::Timeout) if !left.is_zero() => {}
                Err(_) => return Ok(None),
            }
        }
    }
    /// n10 NATIV / B2-stop3 (native rule, no-kill rule): a person's Stop
    /// during a one-shot CLI's turn ends only that CLI (the helper's direct
    /// child), as Ctrl+C ends the CLI in a terminal. What the agent started
    /// stays in the same Job, held until the agent is closed. Only a
    /// retained containment can do this; otherwise `Ok(false)` and nothing
    /// is sent (the caller then keeps its old path).
    pub fn end_direct_child(&mut self) -> io::Result<bool> {
        if !self.retains || self.closed {
            return Ok(false);
        }
        write_frame_to(&mut self.socket.as_ref(), END_DIRECT_CHILD, &[])?;
        Ok(true)
    }
    pub fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        // All socket writes require &mut self, including every chunk of this message.
        if bytes.len() <= MAX_FRAME {
            return write_frame_to(&mut self.socket.as_ref(), 1, bytes);
        }
        for chunk in bytes.chunks(MAX_FRAME) {
            write_frame_to(&mut self.socket.as_ref(), 1, chunk)?;
        }
        Ok(())
    }
    pub fn close_stdin(&mut self) -> io::Result<()> {
        write_frame_to(&mut self.socket.as_ref(), 2, &[])
    }
    pub fn recv_timeout(&mut self, timeout: Duration) -> io::Result<ProcessEvent> {
        if let Some(frame) = self.pending.pop_front() {
            return frame;
        }
        self.events.recv_timeout(timeout).map_err(|e| {
            io::Error::new(
                if matches!(e, mpsc::RecvTimeoutError::Timeout) {
                    io::ErrorKind::TimedOut
                } else {
                    io::ErrorKind::UnexpectedEof
                },
                "contained process event unavailable",
            )
        })?
    }
    /// Close containment and discard pending output. Call `stop_and_drain` when
    /// terminal output still belongs to the caller's journal or answer.
    pub fn stop(&mut self) -> io::Result<()> {
        self.stop_and_drain_with(drop)
    }
    /// Return every already transported output frame only after the supervisor
    /// has closed its Job. Drain until the reader has finished before joining:
    /// a bounded sender must never be joined while its receiver stops reading.
    pub fn stop_and_drain(&mut self) -> io::Result<Vec<ProcessEvent>> {
        let mut tail = Vec::new();
        self.stop_and_drain_with(|event| tail.push(event))?;
        Ok(tail)
    }
    /// Deliver the confirmed tail once, in wire order, without collecting it.
    /// The callback runs on the caller's thread and should not block.
    pub fn stop_and_drain_with(
        &mut self,
        mut consume: impl FnMut(ProcessEvent),
    ) -> io::Result<()> {
        if self.closed {
            return Ok(());
        }
        self.cancel.store(true, Ordering::Release);
        let confirmed = matches!(
            self.supervised.take().map(|h| h.join()),
            Some(Ok(Ok(_) | Err(ProbeError::Cancelled)))
        );
        // A surviving helper can hold a partial frame open indefinitely.
        // Release the socket reader first, but never publish an unconfirmed tail.
        if !confirmed {
            let _ = self.socket.shutdown(Shutdown::Both);
            #[cfg(windows)]
            {
                use std::os::windows::io::AsRawSocket;
                use windows_sys::Win32::System::IO::CancelIoEx;
                // SAFETY: The Arc pins the exact socket used by the blocked recv.
                // No writer is active under &mut self. Null cancels this handle's
                // outstanding I/O without closing it or targeting another thread.
                unsafe { CancelIoEx(self.socket.as_raw_socket() as _, std::ptr::null()) };
            }
        }
        // The socket reader owns the only sender. Drain until it drops that
        // sender, including any last frame queued while the supervisor exited.
        for event in self.pending.drain(..).chain(&self.events).flatten() {
            if confirmed {
                consume(event);
            }
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        if let Ok(mut listening) = self.listening.lock() {
            listening.clear();
        }
        if confirmed {
            let _ = self.socket.shutdown(Shutdown::Both);
            self.closed = true;
            Ok(())
        } else {
            Err(io::Error::other(START_CLOSURE_UNCONFIRMED))
        }
    }
    pub fn closure_confirmed(&self) -> bool {
        self.closed
    }
}
impl Drop for AgentProcess {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}
/// The one reader of the helper's socket: output and exit frames go to the
/// bounded event queue, and only the active request gets a turn reply.
#[allow(clippy::type_complexity)]
fn spawn_reader(
    receive: Arc<TcpStream>,
    observe_direct_child_exit: bool,
    retain_containment_after_exit: bool,
    listening: Arc<Mutex<Vec<listening_ports::Listening>>>,
) -> (
    mpsc::Receiver<io::Result<ProcessEvent>>,
    Weak<TurnReplySlot>,
    thread::JoinHandle<()>,
    Arc<AtomicI64>,
) {
    let (send, events) = mpsc::sync_channel(64);
    let direct_child_exit = Arc::new(AtomicI64::new(i64::MIN));
    let observed_exit = direct_child_exit.clone();
    let active_reply = Arc::new(TurnReplySlot::default());
    let turn_replies = Arc::downgrade(&active_reply);
    let reader = thread::spawn(move || loop {
        let incoming = read_frame_limited(&mut receive.as_ref(), OUTPUT_CHUNK);
        if let Ok((turn_processes::FRAME, bytes)) = &incoming {
            if let Some((answered, ended, remaining)) = turn_processes::parse_numbered_reply(bytes).filter(|_| retain_containment_after_exit) {
                // A late or unnumbered reply never takes the active request's slot.
                let pending = active_reply
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take_if(|(id, _)| Some(*id) == answered);
                if let Some((_, send)) = pending {
                    let _ = send.try_send((ended, remaining));
                }
                continue;
            }
        }
        if let Ok((listening_ports::FRAME, bytes)) = &incoming {
            if let Some(rows) = listening_ports::decode(bytes) {
                if let Ok(mut held) = listening.lock() {
                    *held = rows;
                }
                continue;
            }
        }
        if let Ok((4, bytes)) = &incoming {
            if observe_direct_child_exit && bytes.len() == 4 {
                let code = i32::from_le_bytes(bytes.as_slice().try_into().unwrap());
                if observed_exit
                    .compare_exchange(
                        i64::MIN,
                        i64::from(code),
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    )
                    .is_ok()
                {
                    continue;
                }
            }
        }
        let frame = incoming.and_then(|(kind, bytes)| match kind {
            1 => Ok(ProcessEvent::Stdout(bytes)),
            2 => Ok(ProcessEvent::Stderr(bytes)),
            3 if bytes.len() == 4 => Ok(ProcessEvent::Exit(i32::from_le_bytes(
                bytes
                    .try_into()
                    .map_err(|_| io::Error::other("exit frame"))?,
            ))),
            _ => Err(io::Error::other("invalid contained process frame")),
        });
        let terminal = matches!(&frame, Ok(ProcessEvent::Exit(_)) | Err(_));
        if send.send(frame).is_err() || terminal {
            break;
        }
    });
    (events, turn_replies, reader, direct_child_exit)
}
/// S37-05: output held while a turn request waits, and (F3-V2, RV2 N-b)
/// input the helper holds for a CLI that does not read it, are traced each
/// time another MiB is held. Each path also has its own hard limit.
pub const TRACE_BYTES: usize = 1024 * 1024;
/// True when a count that went from `before` to `after` passed another MiB.
pub fn crosses_trace_mark(before: usize, after: usize) -> bool {
    after / TRACE_BYTES > before / TRACE_BYTES
}
fn frame_bytes(frame: &io::Result<ProcessEvent>) -> usize {
    match frame {
        Ok(ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes)) => bytes.len(),
        _ => 0,
    }
}
/// The message of a spawn error whose helper could not be shown to be gone.
/// Every other spawn error means nothing that spawn started is still running.
pub const START_CLOSURE_UNCONFIRMED: &str = "contained process closure unconfirmed";

/// Stop a helper whose start failed and wait for its supervisor. The original
/// error stands when the supervisor closed its Job; otherwise the error says
/// closure is unconfirmed, so the caller keeps the run open as for any process
/// it cannot prove gone.
fn abandon_start<T>(
    cancel: &AtomicBool,
    supervised: thread::JoinHandle<Result<T, codevalanche_platform::bounded_probe::ProbeError>>,
    error: io::Error,
) -> io::Error {
    cancel.store(true, Ordering::Release);
    match supervised.join() {
        // Stopped and drained, or the helper never started at all.
        Ok(Ok(_))
        | Ok(Err(
            codevalanche_platform::bounded_probe::ProbeError::Cancelled
            | codevalanche_platform::bounded_probe::ProbeError::Spawn
            | codevalanche_platform::bounded_probe::ProbeError::Unsupported,
        )) => error,
        _ => io::Error::other(START_CLOSURE_UNCONFIRMED),
    }
}
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}
pub fn write_frame(socket: &mut TcpStream, kind: u8, bytes: &[u8]) -> io::Result<()> {
    write_frame_to(socket, kind, bytes)
}
fn write_frame_to(socket: &mut impl Write, kind: u8, bytes: &[u8]) -> io::Result<()> {
    if bytes.len() > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "contained process frame exceeds limit",
        ));
    }
    let [a, b, c, d] = (bytes.len() as u32).to_le_bytes();
    socket.write_all(&[kind, a, b, c, d])?;
    socket.write_all(bytes)
}
pub fn read_frame(socket: &mut TcpStream) -> io::Result<(u8, Vec<u8>)> {
    read_frame_limited(socket, MAX_FRAME)
}
fn read_frame_limited(socket: &mut impl Read, data_limit: usize) -> io::Result<(u8, Vec<u8>)> {
    let mut header = [0u8; 5];
    socket.read_exact(&mut header)?;
    let count = u32::from_le_bytes(header[1..].try_into().map_err(io::Error::other)?) as usize;
    if count > MAX_FRAME || (matches!(header[0], 1 | 2) && count > data_limit) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "contained process frame exceeds limit",
        ));
    }
    let mut bytes = vec![0; count];
    socket.read_exact(&mut bytes)?;
    Ok((header[0], bytes))
}
#[cfg(test)]
mod frame_write_tests;
pub mod approval;
pub mod git_env;
pub mod redaction;
pub mod turn_processes;
pub mod listening_ports;
pub mod secret_stream;

#[cfg(test)]
mod start_ack_tests {
    use super::{HANDSHAKE, START_ACK};
    use std::time::Duration;

    #[test]
    fn the_host_gets_longer_than_its_own_snapshot_budget_to_acknowledge_a_spawn() {
        // 1.1.32: the host's custody + undo snapshot (its own 15 s budget) + baseline
        // ran past the old 15 s wait and the first message failed as claude_spawn_failed.
        assert!(START_ACK > HANDSHAKE);
        assert!(START_ACK >= Duration::from_secs(60));
    }
}

#[cfg(test)]
mod start_failure_tests {
    use super::*;

    #[test]
    fn a_helper_that_cannot_start_leaves_nothing_to_confirm() {
        let launch = Launch {
            helper: std::env::temp_dir().join("codevalanche-no-such-helper.exe"),
            executable: PathBuf::from("unused.exe"),
            args: Vec::new(),
            cwd: std::env::temp_dir(),
            env: BTreeMap::new(),
        };
        let error = match AgentProcess::spawn(launch) {
            Ok(_) => panic!("a missing helper cannot start"),
            Err(error) => error,
        };
        assert_ne!(error.to_string(), START_CLOSURE_UNCONFIRMED, "nothing started, so nothing is left to confirm");
    }
}

/// Sol #37 S37-01/S37-02: the owner's side of a turn request, against a
/// scripted helper on a loopback socket (no process, no Job).
#[cfg(test)]
mod s37_turn_answer_tests {
    use super::*;
    use turn_processes::{TurnBegan, UNKNOWN};

    pub(super) fn over_scripted_helper() -> (AgentProcess, TcpStream) {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let helper = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (host, _) = listener.accept().unwrap();
        let host = Arc::new(host);
        let (events, turn_replies, reader, direct_child_exit) = spawn_reader(host.clone(), true, true, Default::default());
        let process = AgentProcess {
            socket: host,
            events,
            cancel: Arc::new(AtomicBool::new(false)),
            supervised: None,
            reader: Some(reader),
            closed: false,
            direct_child_exit,
            retains: true,
            turn_replies,
            pending: Default::default(),
            turn_request: 0,
            listening: Default::default(),
        };
        (process, helper)
    }
    /// The helper's answer, in the form the request was asked in.
    fn answer(asked: &[u8], ended: u32, left: u32) -> Vec<u8> {
        match turn_processes::parse_numbered_request(asked).unwrap().1 {
            Some(id) => turn_processes::numbered_reply(id, ended, left),
            None => turn_processes::reply(ended, left),
        }
    }
    fn request(helper: &mut TcpStream) -> Vec<u8> {
        let (kind, asked) = read_frame(helper).unwrap();
        assert_eq!(kind, turn_processes::FRAME);
        asked
    }
    fn close(mut process: AgentProcess, helper: TcpStream) {
        let _ = helper.shutdown(Shutdown::Both);
        drop(helper);
        let _ = process.stop();
    }

    #[test]
    fn cli_pressure_bounds_output_while_waiting_and_keeps_the_exit() {
        for (size, count) in [(16 * 1024, 2048), (1, 8192)] {
            let (mut process, mut helper) = over_scripted_helper();
            let script = std::thread::spawn(move || {
                let asked = request(&mut helper);
                for i in 0..count {
                    write_frame(&mut helper, 1 + (i % 2) as u8, &vec![i as u8; size]).unwrap();
                }
                write_frame(&mut helper, turn_processes::FRAME, &answer(&asked, 0, 0)).unwrap();
                write_frame(&mut helper, 3, &17_i32.to_le_bytes()).unwrap();
                helper
            });
            let started = Instant::now();
            let reply = process.turn_processes(TurnBegan::at(1), Duration::from_secs(2)).unwrap();
            let pending = process.pending.len();
            let bytes = process.pending.iter().map(frame_bytes).sum::<usize>();
            eprintln!("size={size}, frames={pending}, held={bytes}, wait={:?}, reply={reply:?}", started.elapsed());
            let mut ok = true;
            for i in 0..count {
                let frame = process.recv_timeout(Duration::from_secs(5)).unwrap();
                let data = match frame {
                    ProcessEvent::Stdout(data) if i % 2 == 0 => data,
                    ProcessEvent::Stderr(data) if i % 2 == 1 => data,
                    _ => panic!("unexpected frame {i}"),
                };
                ok &= data.len() == size && data.iter().all(|b| *b == i as u8);
            }
            assert!(matches!(process.recv_timeout(Duration::from_secs(5)).unwrap(), ProcessEvent::Exit(17)));
            close(process, script.join().unwrap());
            assert!(ok);
            assert!(pending <= 4096 && bytes <= 8 * 1024 * 1024);
        }
    }

    /// S37-01: more ordinary output than the owner's queue holds is waiting
    /// in front of the answer, and nobody reads output while the owner waits
    /// for it: the answer still arrives, and every output frame is still
    /// delivered afterwards, once and in order.
    #[test]
    fn n10_s37_01_an_answer_behind_a_full_output_queue_still_arrives() {
        let (mut process, mut helper) = over_scripted_helper();
        let script = std::thread::spawn(move || {
            let asked = request(&mut helper);
            for i in 0..200u32 {
                write_frame(&mut helper, 1, format!("line {i}\n").as_bytes()).unwrap();
            }
            write_frame(&mut helper, turn_processes::FRAME, &answer(&asked, 1, 0)).unwrap();
            helper
        });
        let got = process.turn_processes(TurnBegan::at(1), Duration::from_millis(950)).unwrap();
        let helper = script.join().unwrap();
        assert_eq!(got, Some((1, 0)), "the answer was held back behind ordinary output (S37-01)");
        for i in 0..200u32 {
            match process.recv_timeout(Duration::from_secs(5)).unwrap() {
                ProcessEvent::Stdout(bytes) => assert_eq!(bytes, format!("line {i}\n").into_bytes()),
                other => panic!("unexpected {other:?}"),
            }
        }
        assert!(process.recv_timeout(Duration::from_millis(50)).is_err(), "no frame is delivered twice");
        close(process, helper);
    }

    /// S37-05 (RV1): output held while a request waited, then a Stop: every
    /// frame sent after the request is in the tail once, in order, then
    /// whatever the reader still had.
    /// F3-V2 (RV2 N-b): one trace each time another MiB is held, none below.
    #[test]
    fn n10_f3_v2_a_trace_marks_each_further_mib_held() {
        const M: usize = super::TRACE_BYTES;
        assert!(!super::crosses_trace_mark(0, M - 1));
        assert!(super::crosses_trace_mark(M - 1, M));
        assert!(!super::crosses_trace_mark(M, 2 * M - 1));
        assert!(super::crosses_trace_mark(M + 5, 3 * M));
        assert!(!super::crosses_trace_mark(3 * M, 2 * M), "a queue that shrinks is not traced");
    }

    #[test]
    fn cli_pressure_streamed_stop_keeps_mixed_output_and_exit_exactly_once() {
        let (mut process, writer) = burst_at_close();
        let mut count = 0u32;
        process.stop_and_drain_with(|event| {
            assert!(matches!(
                (&event, count % 2),
                (ProcessEvent::Stdout(_), 0) | (ProcessEvent::Stderr(_), 1) | (ProcessEvent::Exit(_), _)
            ));
            match event {
                ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes) => {
                    assert!(count < 2048);
                    assert_eq!(bytes.len(), OUTPUT_CHUNK);
                    assert_eq!(&bytes[..4], &count.to_le_bytes());
                }
                ProcessEvent::Exit(status) => {
                    assert_eq!((status, count), (17, 2048));
                }
            }
            count += 1;
        }).unwrap();
        writer.join().unwrap();
        assert_eq!(count, 2049);
        process.stop_and_drain_with(|_| panic!("duplicate output")).unwrap();
    }

    #[test]
    fn cli_pressure_unconfirmed_stop_drains_but_never_publishes_tail() {
        let (mut process, mut helper) = over_scripted_helper();
        write_frame(&mut helper, 1, b"held").unwrap();
        write_frame(&mut helper, 3, &17_i32.to_le_bytes()).unwrap();
        let error = process.stop_and_drain_with(|_| panic!("unconfirmed")).unwrap_err();
        assert_eq!(error.to_string(), START_CLOSURE_UNCONFIRMED);
        assert!(!process.closure_confirmed());
    }

    fn burst_at_close() -> (AgentProcess, std::thread::JoinHandle<()>) {
        let (mut process, mut helper) = over_scripted_helper();
        let cancel = process.cancel.clone();
        process.supervised = Some(std::thread::spawn(move || {
            while !cancel.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(codevalanche_platform::bounded_probe::ProbeError::Cancelled)
        }));
        let writer = std::thread::spawn(move || {
            let mut chunk = [0; OUTPUT_CHUNK];
            for index in 0..2048u32 {
                chunk[..4].copy_from_slice(&index.to_le_bytes());
                write_frame(&mut helper, 1 + (index % 2) as u8, &chunk).unwrap();
            }
            write_frame(&mut helper, 3, &17_i32.to_le_bytes()).unwrap();
        });
        (process, writer)
    }

    #[test]
    fn cli_pressure_discard_stop_drains_the_socket_after_cancellation() {
        let (mut process, writer) = burst_at_close();
        let start = std::time::Instant::now();
        process.stop().unwrap();
        eprintln!("discard_stop_32_MiB={:?}", start.elapsed());
        writer.join().unwrap();
        assert!(process.closure_confirmed());
        assert!(process.stop_and_drain().unwrap().is_empty());
    }

    #[test]
    fn n10_s37_05_stop_and_drain_returns_held_output_once_in_order() {
        let (mut process, mut helper) = over_scripted_helper();
        // A supervisor that reports the Job closed when cancelled.
        let cancel = process.cancel.clone();
        process.supervised = Some(std::thread::spawn(move || {
            while !cancel.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(codevalanche_platform::bounded_probe::ProbeError::Cancelled)
        }));
        let script = std::thread::spawn(move || {
            let asked = request(&mut helper);
            for i in 0..150u32 {
                write_frame(&mut helper, 1, format!("held {i}\n").as_bytes()).unwrap();
            }
            write_frame(&mut helper, turn_processes::FRAME, &answer(&asked, 0, 0)).unwrap();
            for i in 150..300u32 {
                write_frame(&mut helper, 2, format!("after {i}\n").as_bytes()).unwrap();
            }
            let _ = helper.shutdown(Shutdown::Both);
        });
        assert_eq!(process.turn_processes(TurnBegan::at(1), Duration::from_millis(950)).unwrap(), Some((0, 0)));
        script.join().unwrap();
        assert!(!process.pending.is_empty(), "precondition: output was held while the request waited");
        let tail = process.stop_and_drain().unwrap();
        let lines: Vec<String> = tail.iter().map(|event| match event {
            ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes) => String::from_utf8_lossy(bytes).into_owned(),
            ProcessEvent::Exit(code) => format!("exit {code}"),
        }).collect();
        let expected: Vec<String> = (0..300u32).map(|i| if i < 150 { format!("held {i}\n") } else { format!("after {i}\n") }).collect();
        assert_eq!(lines, expected, "a frame was lost, repeated or reordered");
        assert!(process.closure_confirmed());
    }

    /// Witness: with no output waiting, the answer comes as before.
    #[test]
    fn n10_s37_01_witness_an_answer_with_nothing_waiting() {
        let (mut process, mut helper) = over_scripted_helper();
        let script = std::thread::spawn(move || {
            let asked = request(&mut helper);
            write_frame(&mut helper, turn_processes::FRAME, &answer(&asked, 0, 2)).unwrap();
            helper
        });
        assert_eq!(process.turn_processes(TurnBegan::at(1), Duration::from_millis(500)).unwrap(), Some((0, 2)));
        close(process, script.join().unwrap());
    }

    #[test]
    fn n10_s37_retired_turn_replies_do_not_hold_the_reader_or_displace_the_current_answer() {
        let wait = Duration::from_secs(5);
        let (mut process, mut helper) = over_scripted_helper();
        helper.set_read_timeout(Some(wait)).unwrap();
        helper.set_write_timeout(Some(wait)).unwrap();
        let (timed_out, release) = mpsc::sync_channel(1);
        let script = std::thread::spawn(move || {
            let first = request(&mut helper);
            release.recv_timeout(wait).unwrap();
            write_frame(&mut helper, turn_processes::FRAME, &answer(&first, 0, 7)).unwrap();
            write_frame(&mut helper, turn_processes::FRAME, &turn_processes::reply(0, 7)).unwrap();
            write_frame(&mut helper, 1, b"reader is still draining").unwrap();

            let second = request(&mut helper);
            write_frame(&mut helper, turn_processes::FRAME, &answer(&second, 0, 3)).unwrap();
            write_frame(&mut helper, turn_processes::FRAME, &answer(&second, 0, 9)).unwrap();
            write_frame(&mut helper, 4, &17_i32.to_le_bytes()).unwrap();
            write_frame(&mut helper, 3, &0_i32.to_le_bytes()).unwrap();
            helper
        });

        assert_eq!(process.turn_answer(TurnBegan::at(1), Duration::ZERO).unwrap(), None);
        assert!(process.turn_replies.upgrade().unwrap().lock().unwrap().is_none());
        timed_out.send(()).unwrap();
        assert!(matches!(
            process.recv_timeout(wait).unwrap(),
            ProcessEvent::Stdout(bytes) if bytes.as_slice() == b"reader is still draining"
        ));
        assert_eq!(process.turn_answer(TurnBegan::at(1), wait).unwrap(), Some((0, 3)));
        assert!(matches!(process.recv_timeout(wait).unwrap(), ProcessEvent::Exit(0)));
        assert_eq!(process.child_exit_code(), Some(17));
        close(process, script.join().unwrap());
    }

    /// S37-02: request A times out; request B is asked; A's late answer arrives
    /// first. B takes only its own answer, for every pairing of 0, some,
    /// and UNKNOWN.
    #[test]
    fn n10_s37_02_a_late_answer_to_an_earlier_request_is_never_taken_for_this_one() {
        for (late, own) in [(5, 0), (UNKNOWN, 0), (0, UNKNOWN), (0, 3)] {
            let (mut process, mut helper) = over_scripted_helper();
            let script = std::thread::spawn(move || {
                let first = request(&mut helper);
                let second = request(&mut helper);
                write_frame(&mut helper, turn_processes::FRAME, &answer(&first, 0, late)).unwrap();
                write_frame(&mut helper, turn_processes::FRAME, &answer(&second, 0, own)).unwrap();
                helper
            });
            assert_eq!(process.turn_processes(TurnBegan::at(1), Duration::from_millis(100)).unwrap(), None, "A times out");
            let got = process.turn_processes(TurnBegan::at(1), Duration::from_millis(950)).unwrap();
            let expected = (own != UNKNOWN).then_some((0, own));
            assert_eq!(got, expected, "B took the late answer {late} to A for its own {own} (S37-02)");
            close(process, script.join().unwrap());
        }
    }
}

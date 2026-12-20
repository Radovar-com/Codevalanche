//! A client for Codevalanche's line-delimited JSON stdio hosts.
//!
//! Four of the shipped Rust authorities speak the same shape — one JSON object
//! per line on stdin, one per line on stdout, requests correlated by a numeric
//! `id`: `codevalanche-pty-host`, `codevalanche-safe-reset`,
//! `codevalanche-windows-power` and `codevalanche-updater-verification`. The
//! `.cjs` main process spawns each one and talks to it exactly this way, so this
//! is a CLIENT of the existing hosts and not a second implementation of any of
//! them.
//!
//! Three properties matter and are enforced here rather than left to callers:
//!
//!   * **the host gets Codevalanche's environment, the CHILD gets none.** These
//!     hosts run as Codevalanche; what a host then spawns is governed by the
//!     host's own protocol (the PTY host takes an explicit `env` list). Nothing
//!     here spreads an environment into a shell.
//!   * **every read is bounded.** A frame larger than the cap, or a host that
//!     goes quiet, produces a typed refusal instead of a hang — a stuck read on
//!     the UI thread is a frozen window.
//!   * **teardown is not optional.** Dropping the client kills the process. A
//!     host that outlived the shell would be exactly the orphan the Job-object
//!     containment exists to prevent.

use std::collections::{BTreeMap, LinkedList};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{RecvError, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::Value;

/// Frames longer than this are refused. The PTY host's own `FrameTooLarge`
/// fatal uses the same reasoning: an unbounded line is an unbounded allocation
/// driven by whatever the child printed.
const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// How long a caller waits for a correlated reply before giving up.
pub const DEFAULT_REPLY_TIMEOUT: Duration = Duration::from_secs(10);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(1);

// Retained wire bytes and queue-node overhead. Linked nodes are freed on pop,
// unlike a VecDeque's high-water slot allocation. The reader may additionally
// own one capped in-flight line; this is not an allocator/RSS-wide limit.
const MAX_QUEUED_FRAME_BYTES: usize = 2 * MAX_FRAME_BYTES;

enum BufferedFrame {
    Json(Box<[u8]>),
    Error(HostProcessError),
}

impl BufferedFrame {
    fn charged_bytes(&self) -> usize {
        let bytes = match self {
            Self::Json(bytes) => bytes.len(),
            Self::Error(_) => 0,
        };
        bytes + 2 * std::mem::size_of::<Self>()
    }

    fn decode(self) -> Result<Value, HostProcessError> {
        match self {
            Self::Error(error) => Err(error),
            Self::Json(bytes) => serde_json::from_slice::<Value>(&bytes)
                .ok()
                .filter(Value::is_object)
                .ok_or(HostProcessError::FrameInvalid),
        }
    }
}

#[derive(Default)]
struct FrameQueueState {
    frames: LinkedList<BufferedFrame>,
    charged_bytes: usize,
    producer_done: bool,
    cancelled: bool,
}

struct HostFrameQueue {
    state: Mutex<FrameQueueState>,
    changed: Condvar,
    limit: usize,
}

impl HostFrameQueue {
    fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(FrameQueueState::default()),
            changed: Condvar::new(),
            limit,
        })
    }

    fn send(&self, frame: BufferedFrame) -> bool {
        let charge = frame.charged_bytes();
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if charge > self.limit {
            return false;
        }
        while !state.cancelled && charge > self.limit - state.charged_bytes {
            let Ok(next) = self.changed.wait(state) else {
                return false;
            };
            state = next;
        }
        if state.cancelled {
            return false;
        }
        state.charged_bytes += charge;
        state.frames.push_back(frame);
        self.changed.notify_all();
        true
    }

    fn finish(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.producer_done = true;
        }
        self.changed.notify_all();
    }

    fn cancel(&self) {
        // Cancellation stops further admission, not delivery of queued frames.
        if let Ok(mut state) = self.state.lock() {
            state.cancelled = true;
        }
        self.changed.notify_all();
    }
}

/// A single consumer of the byte-bounded host FIFO. Dropping it wakes a reader
/// waiting for capacity, including after ownership moved into a PTY pump.
pub struct HostFrameReceiver {
    queue: Arc<HostFrameQueue>,
}

impl HostFrameReceiver {
    pub fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> Result<Result<Value, HostProcessError>, RecvTimeoutError> {
        self.recv_until(Some(std::time::Instant::now() + timeout))
    }

    pub fn recv(&self) -> Result<Result<Value, HostProcessError>, RecvError> {
        self.recv_until(None).map_err(|_| RecvError)
    }

    fn recv_until(
        &self,
        deadline: Option<std::time::Instant>,
    ) -> Result<Result<Value, HostProcessError>, RecvTimeoutError> {
        let mut state = self
            .queue
            .state
            .lock()
            .map_err(|_| RecvTimeoutError::Disconnected)?;
        loop {
            if let Some(frame) = state.frames.pop_front() {
                state.charged_bytes -= frame.charged_bytes();
                self.queue.changed.notify_all();
                drop(state);
                return Ok(frame.decode());
            }
            if state.producer_done || state.cancelled {
                return Err(RecvTimeoutError::Disconnected);
            }
            state = if let Some(deadline) = deadline {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return Err(RecvTimeoutError::Timeout);
                }
                self.queue
                    .changed
                    .wait_timeout(state, remaining)
                    .map_err(|_| RecvTimeoutError::Disconnected)?
                    .0
            } else {
                self.queue
                    .changed
                    .wait(state)
                    .map_err(|_| RecvTimeoutError::Disconnected)?
            };
        }
    }
}

impl Drop for HostFrameReceiver {
    fn drop(&mut self) {
        self.queue.cancel();
    }
}

struct FinishProducer(Arc<HostFrameQueue>);
impl Drop for FinishProducer {
    fn drop(&mut self) {
        self.0.finish();
    }
}

/// Check each buffered slice before copying it into the frame. `read_line`
/// cannot enforce this boundary: it keeps allocating until newline or EOF.
fn read_capped_host_line(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
) -> Result<usize, HostProcessError> {
    line.clear();
    loop {
        let available = match reader.fill_buf() {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(HostProcessError::Exited),
        };
        if available.is_empty() {
            return Ok(line.len());
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |index| index + 1);
        if count > MAX_FRAME_BYTES - line.len() {
            return Err(HostProcessError::FrameInvalid);
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count);
        if newline.is_some() {
            return Ok(line.len());
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostProcessError {
    /// No executable at the resolved path. The caller turns this into its
    /// group's own "authority unavailable" code rather than inventing one.
    Unavailable,
    SpawnFailed,
    WriteFailed,
    /// The host produced nothing within the deadline.
    Timeout,
    /// The host exited, or its stdout closed.
    Exited,
    /// A line that was not a JSON object, or a frame past the cap.
    FrameInvalid,
    StartupOrderingUnavailable,
}

impl HostProcessError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Unavailable => "host_unavailable",
            Self::SpawnFailed => "host_spawn_failed",
            Self::WriteFailed => "host_write_failed",
            Self::Timeout => "host_timeout",
            Self::Exited => "host_exited",
            Self::FrameInvalid => "host_frame_invalid",
            Self::StartupOrderingUnavailable => "host_startup_ordering_unavailable",
        }
    }
}

/// Resolves one of the shipped host executables.
///
/// The order mirrors the retired Node PTY runtime: an explicit
/// environment override first, then the packaged `native/` directory beside the
/// shell. There is deliberately no PATH lookup — a host found on PATH is a host
/// somebody else can put there.
pub fn resolve_host_executable(
    override_env_name: &str,
    executable_name: &str,
    packaged_native_dir: Option<&Path>,
) -> Result<PathBuf, HostProcessError> {
    if let Ok(explicit) = std::env::var(override_env_name) {
        let candidate = PathBuf::from(explicit.trim());
        if candidate.is_absolute() && candidate.is_file() {
            return Ok(candidate);
        }
        // An override that names nothing is a refusal, never a silent fallback:
        // a developer who pointed at a stale build must be told.
        return Err(HostProcessError::Unavailable);
    }
    let packaged = packaged_native_dir.map(|directory| directory.join(executable_name));
    match packaged {
        Some(candidate) if candidate.is_file() => Ok(candidate),
        _ => Err(HostProcessError::Unavailable),
    }
}

/// One running host process and its correlated frame stream.
pub struct HostProcess {
    child: Arc<Mutex<Child>>,
    stdin: Option<ChildStdin>,
    frames: HostFrameReceiver,
    frame_queue: Arc<HostFrameQueue>,
}

/// A cancellation handle independent of stdin/stdout request ownership.
///
/// The caller waiting on a host response never locks the child object, so the
/// shell's main thread can kill it immediately without waiting for that request
/// mutex or its deadline.
#[derive(Clone)]
pub struct HostProcessKillHandle {
    child: Arc<Mutex<Child>>,
    frame_queue: Arc<HostFrameQueue>,
}

impl HostProcessKillHandle {
    pub fn pid(&self) -> Option<u32> {
        self.child.lock().ok().map(|child| child.id())
    }

    /// Kill and reap with a hard upper bound. Returns true once the child is
    /// observed exited; false means the deadline elapsed or the lock poisoned.
    pub fn terminate(&self, timeout: Duration) -> bool {
        self.frame_queue.cancel();
        let Ok(mut child) = self.child.lock() else {
            return false;
        };
        if child.try_wait().ok().flatten().is_some() {
            return true;
        }
        let _ = child.kill();
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if child.try_wait().ok().flatten().is_some() {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl HostProcess {
    /// Spawns the host with no inherited environment.
    ///
    /// `stderr` is inherited rather than piped: a host's diagnostics belong in
    /// the shell log, and a piped stderr nobody drains is a deadlock waiting for
    /// a verbose failure.
    pub fn spawn(executable: &Path, args: &[String]) -> Result<Self, HostProcessError> {
        Self::spawn_with_env(executable, args, None)
    }

    /// Spawns with a REPLACEMENT environment rather than an inherited one.
    ///
    /// The environment is cleared in every case. `Some(allow_list)` then passes
    /// only those names, which is what the power host needs. `None` gives the
    /// native helper no ambient values; the PTY host receives the terminal's
    /// separately allowlisted environment in its explicit `open` frame.
    pub fn spawn_with_env(
        executable: &Path,
        args: &[String],
        env: Option<&BTreeMap<String, String>>,
    ) -> Result<Self, HostProcessError> {
        if !executable.is_file() {
            return Err(HostProcessError::Unavailable);
        }
        let mut command = Command::new(executable);
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        command.env_clear();
        if let Some(allowed) = env {
            command.envs(allowed);
        }
        let mut child = codevalanche_platform::spawn_background(&mut command)
            .map_err(|_| HostProcessError::SpawnFailed)?;
        let stdin = child.stdin.take().ok_or(HostProcessError::SpawnFailed)?;
        let stdout = child.stdout.take().ok_or(HostProcessError::SpawnFailed)?;

        let frame_queue = HostFrameQueue::new(MAX_QUEUED_FRAME_BYTES);
        let sender = Arc::clone(&frame_queue);
        let frames = HostFrameReceiver {
            queue: Arc::clone(&frame_queue),
        };
        thread::spawn(move || {
            let _finish = FinishProducer(Arc::clone(&sender));
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::with_capacity(8192);
            loop {
                match read_capped_host_line(&mut reader, &mut line) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(error) => {
                        sender.send(BufferedFrame::Error(error));
                        break;
                    }
                }
                let Ok(text) = std::str::from_utf8(&line) else {
                    sender.send(BufferedFrame::Error(HostProcessError::Exited));
                    break;
                };
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // Validate without retaining an expanded serde Value while the
                // consumer is stalled. Actual decoding belongs to the receiver.
                let valid = trimmed.starts_with('{')
                    && serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_ok();
                let frame = if valid {
                    BufferedFrame::Json(std::mem::take(&mut line).into_boxed_slice())
                } else {
                    BufferedFrame::Error(HostProcessError::FrameInvalid)
                };
                if !sender.send(frame) || !valid {
                    break;
                }
            }
        });

        Ok(Self {
            child: Arc::new(Mutex::new(child)),
            stdin: Some(stdin),
            frames,
            frame_queue,
        })
    }

    pub fn send(&mut self, frame: &Value) -> Result<(), HostProcessError> {
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(HostProcessError::Exited);
        };
        let mut line = serde_json::to_vec(frame).map_err(|_| HostProcessError::WriteFailed)?;
        line.push(b'\n');
        stdin
            .write_all(&line)
            .and_then(|()| stdin.flush())
            .map_err(|_| HostProcessError::WriteFailed)
    }

    pub fn kill_handle(&self) -> HostProcessKillHandle {
        HostProcessKillHandle {
            child: Arc::clone(&self.child),
            frame_queue: Arc::clone(&self.frame_queue),
        }
    }

    pub fn pid(&self) -> Option<u32> {
        self.kill_handle().pid()
    }

    /// Probe process death without waiting for the process or a concurrent
    /// kill handle. A busy handle or an OS query error is not proof of death.
    pub fn has_exited(&self) -> bool {
        self.child
            .try_lock()
            .ok()
            .is_some_and(|mut child| child.try_wait().ok().flatten().is_some())
    }

    /// Sends the only frame a one-shot host accepts, then closes its input.
    ///
    /// Most authority hosts are reusable and keep stdin open between calls. A
    /// one-shot satellite instead reads its request to EOF before answering;
    /// waiting for that answer while retaining `ChildStdin` deadlocks both
    /// processes until the caller's timeout. Dropping the writer after the
    /// flushed line preserves the same bounded frame while delivering EOF.
    pub fn send_then_close_stdin(&mut self, frame: &Value) -> Result<(), HostProcessError> {
        self.send(frame)?;
        self.stdin.take();
        Ok(())
    }

    /// Reads the next frame, or times out.
    pub fn recv(&self, timeout: Duration) -> Result<Value, HostProcessError> {
        match self.frames.recv_timeout(timeout) {
            Ok(Ok(frame)) => Ok(frame),
            Ok(Err(error)) => Err(error),
            Err(RecvTimeoutError::Timeout) => Err(HostProcessError::Timeout),
            Err(RecvTimeoutError::Disconnected) => Err(HostProcessError::Exited),
        }
    }

    /// Startup/control exchanges have exactly one expected next reply. Native
    /// PTY startup emits `opened` before any session output; bridge calls are
    /// serialized and its stdout carries only correlated replies. A mismatch is
    /// a protocol failure, never an unbounded stash with no active consumer.
    pub fn recv_expected(
        &self,
        timeout: Duration,
        accept: impl Fn(&Value) -> bool,
    ) -> Result<Value, HostProcessError> {
        let frame = self.recv(timeout)?;
        if accept(&frame) {
            Ok(frame)
        } else {
            Err(HostProcessError::FrameInvalid)
        }
    }

    /// Hands the frame stream to a pump thread.
    ///
    /// Used once per session, AFTER the synchronous handshake: from then on the
    /// host's unsolicited frames (output, exit) belong to the pump, and this
    /// process keeps only the writing half. Killing the child still ends the
    /// reader thread, so the pump sees a disconnect and stops.
    pub fn take_frames(&mut self) -> HostFrameReceiver {
        let queue = HostFrameQueue::new(MAX_QUEUED_FRAME_BYTES);
        queue.finish();
        let empty = HostFrameReceiver { queue };
        std::mem::replace(&mut self.frames, empty)
    }

    /// Closes stdin so a host that exits on EOF can settle, then kills the tree.
    pub fn shutdown(&mut self) {
        self.stdin.take();
        let _ = self.kill_handle().terminate(SHUTDOWN_WAIT_TIMEOUT);
    }
}

impl Drop for HostProcess {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn buffered_json(value: Value) -> BufferedFrame {
        BufferedFrame::Json(serde_json::to_vec(&value).unwrap().into_boxed_slice())
    }

    #[test]
    fn byte_backpressure_preserves_a_finite_burst_and_its_terminal_reply() {
        let queue = HostFrameQueue::new(9_000);
        let receiver = HostFrameReceiver {
            queue: Arc::clone(&queue),
        };
        let (sent, done) = std::sync::mpsc::channel();
        let producer = {
            let queue = Arc::clone(&queue);
            thread::spawn(move || {
                for seq in 0..32 {
                    assert!(queue.send(buffered_json(
                        serde_json::json!({"seq":seq,"data":"x".repeat(4_000)})
                    )));
                }
                assert!(queue.send(buffered_json(serde_json::json!({"id":42,"terminal":true}))));
                queue.finish();
                sent.send(()).unwrap();
            })
        };
        assert!(done.recv_timeout(Duration::from_millis(100)).is_err());
        {
            let state = queue.state.lock().unwrap();
            assert!(state.charged_bytes <= 9_000);
            assert!(state.frames.len() <= 2);
        }
        for seq in 0..32 {
            assert_eq!(
                receiver
                    .recv_timeout(Duration::from_secs(1))
                    .unwrap()
                    .unwrap()["seq"],
                seq
            );
        }
        assert_eq!(
            receiver
                .recv_timeout(Duration::from_secs(1))
                .unwrap()
                .unwrap()["terminal"],
            true
        );
        done.recv_timeout(Duration::from_secs(1)).unwrap();
        producer.join().unwrap();
        assert_eq!(queue.state.lock().unwrap().charged_bytes, 0);
        assert_eq!(
            receiver.recv_timeout(Duration::from_millis(1)),
            Err(RecvTimeoutError::Disconnected)
        );
    }

    #[test]
    fn cancellation_and_receiver_drop_wake_a_producer_waiting_for_bytes() {
        for drop_receiver in [false, true] {
            let frame = || buffered_json(serde_json::json!({"data":"x".repeat(100)}));
            let queue = HostFrameQueue::new(frame().charged_bytes());
            let receiver = HostFrameReceiver {
                queue: Arc::clone(&queue),
            };
            assert!(queue.send(frame()));
            let (sent, done) = std::sync::mpsc::channel();
            let producer = {
                let queue = Arc::clone(&queue);
                thread::spawn(move || sent.send(queue.send(frame())).unwrap())
            };
            assert!(done.recv_timeout(Duration::from_millis(50)).is_err());
            if drop_receiver {
                drop(receiver);
            } else {
                queue.cancel();
                assert!(
                    receiver
                        .recv_timeout(Duration::from_secs(1))
                        .unwrap()
                        .is_ok(),
                    "accepted frame remains deliverable after cancellation"
                );
            }
            assert!(!done.recv_timeout(Duration::from_secs(1)).unwrap());
            producer.join().unwrap();
        }
    }

    #[test]
    fn one_legal_four_mib_frame_fits_the_byte_queue() {
        let mut bytes = b"{\"data\":\"".to_vec();
        bytes.resize(MAX_FRAME_BYTES - 3, b'x');
        bytes.extend_from_slice(b"\"}\n");
        assert_eq!(bytes.len(), MAX_FRAME_BYTES);
        let queue = HostFrameQueue::new(MAX_QUEUED_FRAME_BYTES);
        let receiver = HostFrameReceiver {
            queue: Arc::clone(&queue),
        };
        assert!(queue.send(BufferedFrame::Json(bytes.into_boxed_slice())));
        assert!(receiver
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap()
            .is_object());
    }

    #[test]
    fn tiny_frame_high_water_does_not_leave_slot_debt_for_later_large_frames() {
        let queue = HostFrameQueue::new(65_536);
        let receiver = HostFrameReceiver {
            queue: Arc::clone(&queue),
        };
        let tiny_charge = buffered_json(serde_json::json!({})).charged_bytes();
        let count = queue.limit / tiny_charge;
        for _ in 0..count {
            assert!(queue.send(buffered_json(serde_json::json!({}))));
        }
        for _ in 0..count {
            receiver
                .recv_timeout(Duration::from_secs(1))
                .unwrap()
                .unwrap();
        }
        {
            let state = queue.state.lock().unwrap();
            assert_eq!(state.charged_bytes, 0);
            assert!(state.frames.is_empty()); // LinkedList owns no nodes when empty.
        }
        let large = buffered_json(serde_json::json!({"data":"x".repeat(60_000)}));
        let charged = large.charged_bytes();
        assert!(queue.send(large));
        assert_eq!(queue.state.lock().unwrap().charged_bytes, charged);
        assert!(charged <= queue.limit);
        receiver
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap();
        assert_eq!(queue.state.lock().unwrap().charged_bytes, 0);
    }

    #[test]
    fn finite_unread_native_burst_backpressures_and_then_delivers_every_frame() {
        let root = tempdir().unwrap();
        let source = root.path().join("burst.rs");
        let executable = root
            .path()
            .join(if cfg!(windows) { "burst.exe" } else { "burst" });
        let marker = root.path().join("finished");
        fs::write(&source,r#"
            use std::{io::Write,time::Duration};
            fn main(){
                std::thread::spawn(||{std::thread::sleep(Duration::from_secs(8));std::process::exit(0)});
                let mut out=std::io::stdout().lock();
                writeln!(out,"{{\"ready\":true}}").unwrap();out.flush().unwrap();
                let payload="x".repeat(65536);
                for seq in 0..256{writeln!(out,"{{\"seq\":{},\"data\":\"{}\"}}",seq,payload).unwrap();}
                writeln!(out,"{{\"id\":42,\"terminal\":true}}").unwrap();
                out.flush().unwrap();std::fs::write(std::env::args().nth(1).unwrap(),"done").unwrap();
            }
        "#).unwrap();
        assert!(Command::new("rustc")
            .arg(source)
            .arg("-o")
            .arg(&executable)
            .status()
            .unwrap()
            .success());
        let host =
            HostProcess::spawn(&executable, &[marker.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(host.recv(Duration::from_secs(2)).unwrap()["ready"], true);
        thread::sleep(Duration::from_secs(2));
        assert!(
            !marker.exists(),
            "sixteen-MiB burst must not fit an unread eight-MiB queue"
        );
        assert!(host.frame_queue.state.lock().unwrap().charged_bytes <= MAX_QUEUED_FRAME_BYTES);
        for seq in 0..256 {
            assert_eq!(host.recv(Duration::from_secs(2)).unwrap()["seq"], seq);
        }
        assert_eq!(
            host.recv_expected(Duration::from_secs(2), |frame| frame["id"] == 42)
                .unwrap()["terminal"],
            true
        );

        let cancelled = HostProcess::spawn(
            &executable,
            &[root
                .path()
                .join("cancelled-marker")
                .to_string_lossy()
                .into_owned()],
        )
        .unwrap();
        assert_eq!(
            cancelled.recv(Duration::from_secs(2)).unwrap()["ready"],
            true
        );
        thread::sleep(Duration::from_millis(200));
        assert!(cancelled.kill_handle().terminate(Duration::from_secs(1)));
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        while !cancelled.frame_queue.state.lock().unwrap().producer_done
            && std::time::Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(2));
        }
        assert!(
            cancelled.frame_queue.state.lock().unwrap().producer_done,
            "kill wakes the backpressured reader, not just the child"
        );
        let mut delivered = 0;
        while let Ok(frame) = cancelled.recv(Duration::from_millis(10)) {
            assert_eq!(frame["seq"], delivered);
            delivered += 1;
        }
        assert!(
            delivered > 0 && delivered < 256,
            "accepted frames drain after explicit cancellation without gaps"
        );
    }

    #[test]
    fn an_unterminated_oversized_frame_refuses_before_waiting_for_more_input() {
        // This stream supplies cap + 1 bytes, then fails if the reader tries
        // to wait for a newline or EOF. No huge allocation or live host needed.
        struct StalledAfterOversize {
            remaining: usize,
            consumed: usize,
        }
        impl std::io::Read for StalledAfterOversize {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                unreachable!("the bounded reader must use BufRead")
            }
        }
        impl BufRead for StalledAfterOversize {
            fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
                if self.remaining == 0 {
                    return Err(std::io::ErrorKind::WouldBlock.into());
                }
                static CHUNK: [u8; 8192] = [b'x'; 8192];
                Ok(&CHUNK[..self.remaining.min(CHUNK.len())])
            }
            fn consume(&mut self, amount: usize) {
                self.remaining -= amount;
                self.consumed += amount;
            }
        }
        let mut reader = StalledAfterOversize {
            remaining: MAX_FRAME_BYTES + 1,
            consumed: 0,
        };
        let mut line = Vec::new();
        assert_eq!(
            read_capped_host_line(&mut reader, &mut line),
            Err(HostProcessError::FrameInvalid)
        );
        assert!(
            line.len() <= MAX_FRAME_BYTES,
            "oversize bytes must not enter the frame allocation"
        );
        assert!(reader.consumed <= MAX_FRAME_BYTES);
    }

    #[test]
    fn capped_lines_preserve_the_exact_limit_and_eof_without_newline() {
        for newline in [false, true] {
            let mut bytes = b"{\"text\":\"".to_vec();
            bytes.resize(MAX_FRAME_BYTES - 2 - usize::from(newline), b'x');
            bytes.extend_from_slice(b"\"}");
            if newline {
                bytes.push(b'\n');
            }
            let mut reader = std::io::Cursor::new(&bytes);
            let mut line = Vec::new();
            assert_eq!(
                read_capped_host_line(&mut reader, &mut line),
                Ok(MAX_FRAME_BYTES)
            );
            assert_eq!(line, bytes);
            assert!(serde_json::from_slice::<Value>(&line).unwrap().is_object());
            assert_eq!(read_capped_host_line(&mut reader, &mut line), Ok(0));
        }
    }

    #[test]
    fn oversized_terminated_frames_refuse_without_affecting_the_preceding_frame() {
        let mut bytes = b"{}\n".to_vec();
        bytes.resize(bytes.len() + MAX_FRAME_BYTES, b'x');
        bytes.push(b'\n');
        let mut reader = BufReader::new(std::io::Cursor::new(bytes));
        let mut line = Vec::new();
        assert_eq!(read_capped_host_line(&mut reader, &mut line), Ok(3));
        assert_eq!(line, b"{}\n");
        assert_eq!(
            read_capped_host_line(&mut reader, &mut line),
            Err(HostProcessError::FrameInvalid)
        );
        assert!(line.len() <= MAX_FRAME_BYTES);
    }

    #[test]
    fn capped_lines_preserve_empty_crlf_utf8_and_adjacent_frames() {
        let bytes = "\n{\"text\":\"🧊é\"}\r\n{}".as_bytes();
        let mut reader = BufReader::with_capacity(1, std::io::Cursor::new(bytes));
        let mut line = Vec::new();
        assert_eq!(read_capped_host_line(&mut reader, &mut line), Ok(1));
        assert_eq!(line, b"\n");
        read_capped_host_line(&mut reader, &mut line).unwrap();
        let value: Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(value["text"], "🧊é");
        assert!(line.ends_with(b"\r\n"));
        assert_eq!(read_capped_host_line(&mut reader, &mut line), Ok(2));
        assert_eq!(line, b"{}");
        assert_eq!(read_capped_host_line(&mut reader, &mut line), Ok(0));
    }

    #[test]
    fn capped_lines_keep_invalid_utf8_as_bytes_for_the_existing_refusal() {
        let mut reader = std::io::Cursor::new([0xff, b'\n']);
        let mut line = Vec::new();
        assert_eq!(read_capped_host_line(&mut reader, &mut line), Ok(2));
        assert!(std::str::from_utf8(&line).is_err());
    }

    #[test]
    fn an_override_naming_nothing_refuses_rather_than_falling_back() {
        let directory = tempdir().expect("tempdir");
        let native = directory.path().join("native");
        fs::create_dir_all(&native).expect("native dir");
        let packaged = native.join("codevalanche-pty-host.exe");
        fs::write(&packaged, b"stub").expect("packaged stub");

        // With no override the packaged copy is found.
        let resolved = resolve_host_executable(
            "CODEVALANCHE_TEST_HOST_EXE_ABSENT",
            "codevalanche-pty-host.exe",
            Some(&native),
        );
        assert_eq!(resolved.as_deref(), Ok(packaged.as_path()));

        // A missing packaged copy is unavailable, not a PATH lookup.
        let resolved = resolve_host_executable(
            "CODEVALANCHE_TEST_HOST_EXE_ABSENT",
            "codevalanche-missing-host.exe",
            Some(&native),
        );
        assert_eq!(resolved, Err(HostProcessError::Unavailable));

        // And no packaged directory at all is unavailable too.
        let resolved = resolve_host_executable(
            "CODEVALANCHE_TEST_HOST_EXE_ABSENT",
            "codevalanche-pty-host.exe",
            None,
        );
        assert_eq!(resolved, Err(HostProcessError::Unavailable));
    }

    #[test]
    fn spawning_a_path_that_is_not_a_file_is_unavailable() {
        let directory = tempdir().expect("tempdir");
        let missing = directory.path().join("nothing.exe");
        assert_eq!(
            HostProcess::spawn(&missing, &[]).err(),
            Some(HostProcessError::Unavailable)
        );
    }

    #[test]
    fn error_codes_are_the_ones_the_power_authority_already_reports() {
        // These strings are the vocabulary `windows-power.cjs` settles with, so a
        // refusal reads the same on either shell.
        assert_eq!(HostProcessError::Unavailable.code(), "host_unavailable");
        assert_eq!(HostProcessError::SpawnFailed.code(), "host_spawn_failed");
        assert_eq!(HostProcessError::Timeout.code(), "host_timeout");
        assert_eq!(HostProcessError::Exited.code(), "host_exited");
        assert_eq!(HostProcessError::WriteFailed.code(), "host_write_failed");
    }

    #[test]
    fn a_one_shot_host_receives_eof_before_its_response_deadline() {
        // The bridge-TLS satellite reads its single request with `read_to_end`
        // and answers only after stdin reaches EOF. This probe likewise reads
        // one line and then blocks on a second read until the writer closes.
        #[cfg(windows)]
        let (command, args) = {
            let command = PathBuf::from(std::env::var_os("ComSpec").expect("ComSpec"));
            let args = vec![
                "/D".to_owned(),
                "/Q".to_owned(),
                "/C".to_owned(),
                "set /p first= & set /p second= & echo {}".to_owned(),
            ];
            (command, args)
        };
        #[cfg(unix)]
        let (command, args) = {
            let command = PathBuf::from("/bin/sh");
            let args = vec![
                "-c".to_owned(),
                "IFS= read -r first; IFS= read -r second; printf '{}\\n'".to_owned(),
            ];
            (command, args)
        };

        let mut host = HostProcess::spawn(&command, &args).expect("spawn EOF probe");
        host.send_then_close_stdin(&serde_json::json!({ "request": true }))
            .expect("send one-shot frame");
        let frame = host
            .recv(Duration::from_secs(5))
            .expect("one-shot host answers after EOF");
        assert!(frame.is_object());
    }

    #[cfg(windows)]
    #[test]
    fn the_default_pty_host_wrapper_does_not_inherit_a_parent_secret() {
        const SENTINEL: &str = "CODEVALANCHE_HOST_PROCESS_SECRET_SENTINEL";
        let previous = std::env::var_os(SENTINEL);
        std::env::set_var(SENTINEL, "must-not-cross");
        let directory = tempdir().expect("tempdir");
        let probe = directory.path().join("environment-probe.cmd");
        fs::write(
            &probe,
            format!(
                "@echo off\r\nif defined {SENTINEL} (echo {{\"leaked\":true}}) else (echo {{\"leaked\":false}})\r\n"
            ),
        )
        .expect("write probe");
        let command = PathBuf::from(std::env::var_os("ComSpec").expect("ComSpec"));
        let args = vec![
            "/D".to_owned(),
            "/Q".to_owned(),
            "/C".to_owned(),
            probe.to_string_lossy().into_owned(),
        ];
        let host = HostProcess::spawn(&command, &args).expect("spawn cmd");
        match previous {
            Some(value) => std::env::set_var(SENTINEL, value),
            None => std::env::remove_var(SENTINEL),
        }
        let frame = host.recv(DEFAULT_REPLY_TIMEOUT).expect("cmd frame");
        assert_eq!(frame["leaked"], Value::Bool(false));
    }
}

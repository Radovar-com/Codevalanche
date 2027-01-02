//! Private relay, started inside the existing process-supervisor authority.
use codevalanche_agent_process::{
    crosses_trace_mark, listening_ports, read_frame, turn_processes, write_frame, Launch,
    END_DIRECT_CHILD, OUTPUT_CHUNK, STILL_STARTING,
};
use std::{
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpStream},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex, Weak,
    },
    thread,
    time::Duration,
};
/// The owner's connection is gone (it exited or was killed): on Windows the Job
/// closes with the owner and takes every descendant with it. A POSIX process
/// group has no such kill-on-close, so the relay does it itself and ends its own
/// group, but only when it IS the group leader (the owner started it with
/// `process_group(0)`); a relay that shares the owner's group never signals it.
#[cfg(unix)]
fn end_own_group_when_owner_is_gone() {
    // SAFETY: getpgrp/getpid have no preconditions; kill(0, SIGKILL) signals only
    // this process's own group, which the leader check above ties to this relay.
    unsafe {
        if libc::getpgrp() == libc::getpid() {
            libc::kill(0, libc::SIGKILL);
        }
    }
}
#[cfg(not(unix))]
fn end_own_group_when_owner_is_gone() {}

/// n10 NATIV / B2-stop3: ends the CLI only, as Ctrl+C does in a terminal:
/// the direct child (TerminateProcess / SIGKILL to its pid), never the Job or
/// the process group. On Windows an npm `.cmd` shim runs the CLI as the
/// child of cmd.exe, so the shim's own children (the CLI) end too; what the
/// CLI itself started stays.
fn end_cli(child: &mut Child) {
    #[cfg(windows)]
    shim::end_cli_under_shim(child.id());
    let _ = child.kill();
}

#[cfg(windows)]
mod shim {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
            Threading::{GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE},
        },
    };
    /// Every process in the system: (pid, parent pid, executable name).
    fn processes() -> Vec<(u32, u32, String)> {
        let mut all = Vec::new();
        // SAFETY: a snapshot handle is closed below; the entry is sized as required.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return all;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut more = Process32FirstW(snapshot, &mut entry) != 0;
            while more {
                let end = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
                all.push((entry.th32ProcessID, entry.th32ParentProcessID, String::from_utf16_lossy(&entry.szExeFile[..end])));
                more = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        all
    }
    fn created(pid: u32, access: u32) -> Option<(windows_sys::Win32::Foundation::HANDLE, u64)> {
        // SAFETY: the handle is returned to the caller, who closes it.
        unsafe {
            let handle = OpenProcess(access | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut creation, mut exit, mut kernel, mut user) = (zero, zero, zero, zero);
            if GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) == 0 {
                CloseHandle(handle);
                return None;
            }
            Some((handle, (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime)))
        }
    }
    /// When the direct child is cmd.exe (a `.cmd`/`.bat` shim), its children
    /// in this helper's own Job are the CLI: they end (B2-stop3b, RV1 N1:
    /// never someone else's process). Each one is pinned by an open handle
    /// first, then checked again: still in our Job, created after the shim.
    pub(super) fn end_cli_under_shim(root: u32) {
        let Some(job) = codevalanche_agent_process::turn_processes::own_job_pids() else { return };
        let chosen = codevalanche_agent_process::turn_processes::cli_under_shim(&processes(), root, &job);
        if chosen.is_empty() {
            return;
        }
        let Some((shim, since)) = created(root, 0) else { return };
        for pid in chosen {
            if let Some((handle, at)) = created(pid, PROCESS_TERMINATE) {
                // The handle holds the pid: membership read now names this process.
                let still_ours = codevalanche_agent_process::turn_processes::own_job_pids().is_some_and(|job| job.contains(&pid));
                if still_ours && at >= since {
                    // SAFETY: an open handle to that one process.
                    unsafe { TerminateProcess(handle, 1) };
                }
                // SAFETY: opened above.
                unsafe { CloseHandle(handle) };
            }
        }
        // SAFETY: opened above.
        unsafe { CloseHandle(shim) };
    }
}

/// Something waits for the helper's loop: output, input that failed, an owner's
/// request, an answer, a port report, or the end of the CLI.
type Wake = (Mutex<bool>, std::sync::Condvar);

/// The longest the loop sleeps when nothing woke it. Everything it serves
/// wakes it, so this is only a safety net.
const QUIET: Duration = Duration::from_secs(5);
/// How often it looks for the CLI's exit when nothing can wait for that exit.
const EXIT_UNWATCHED: Duration = Duration::from_millis(50);

fn notify_wake(wake: &Wake) {
    if let Ok(mut pending) = wake.0.lock() {
        *pending = true;
        wake.1.notify_one();
    }
}

fn wait_for_wake(wake: &Wake, timeout: Duration) {
    if let Ok(mut pending) = wake.0.lock() {
        if !*pending {
            let (mut guard, _) = wake.1.wait_timeout(pending, timeout).unwrap_or_else(|e| e.into_inner());
            *guard = false;
        } else {
            *pending = false;
        }
    }
}

/// Runs `serve` whenever something wakes the loop, until the CLI has exited.
/// `serve` says whether more is already waiting. The exit itself is a wake:
/// asking for it every 50 ms cost each idle agent about 4% of a core.
fn until_the_cli_exits(
    child: &mut Child,
    wake: &Arc<Wake>,
    mut serve: impl FnMut(&mut Child) -> io::Result<bool>,
) -> io::Result<ExitStatus> {
    let exited = wake.clone();
    let watched = codevalanche_platform::child_exit::on_exit(child, move || notify_wake(&exited)).is_ok();
    let pause = if watched { QUIET } else { EXIT_UNWATCHED };
    loop {
        let more = serve(child)?;
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if !more {
            wait_for_wake(wake, pause);
        }
    }
}

fn owner_loss_channel() -> (mpsc::SyncSender<()>, mpsc::Receiver<()>) {
    mpsc::sync_channel(2)
}

/// P15: the most input frames waiting for the child's stdin writer.
const STDIN_QUEUE_FRAMES: usize = 4_096;
/// P15: the most input bytes held for a CLI that is not reading them.
const STDIN_HELD_MAX: usize = 256 * 1024 * 1024;
/// P15: answers to turn-process requests waiting for the socket writer.
const TURN_ANSWERS_QUEUED: usize = 64;

/// Hands one input frame to the stdin writer without ever stopping the
/// socket reader (S37-05). Past either cap the input cannot be delivered, so
/// the relay ends, as a failed write to the child ends it.
fn queue_child_input(
    held: &AtomicUsize,
    queue: &mpsc::SyncSender<Option<Vec<u8>>>,
    message: Option<Vec<u8>>,
) -> bool {
    let size = message.as_ref().map_or(0, Vec::len);
    let before = held.fetch_add(size, Ordering::AcqRel);
    let after = before + size;
    if crosses_trace_mark(before, after) {
        eprintln!("codevalanche-agent-process: {after} bytes of input held for a CLI that is not reading it");
    }
    if after > STDIN_HELD_MAX {
        held.fetch_sub(size, Ordering::AcqRel);
        eprintln!("codevalanche-agent-process: input cap reached for a CLI that is not reading it; the relay ends");
        return false;
    }
    if queue.try_send(message).is_err() {
        held.fetch_sub(size, Ordering::AcqRel);
        eprintln!("codevalanche-agent-process: input queue full or closed for a CLI that is not reading it; the relay ends");
        return false;
    }
    true
}

/// A latest-wins signal: one waiting is as good as many.
fn signal(queue: &mpsc::SyncSender<()>) -> bool {
    !matches!(queue.try_send(()), Err(mpsc::TrySendError::Disconnected(_)))
}

/// How late the tests (debug builds) make the end of a CLI, so that what happens before it is
/// gone can be tried; a release build ends it at once.
fn end_cli_after(env: &std::collections::BTreeMap<String, String>) -> Duration {
    #[cfg(debug_assertions)]
    if let Some(ms) = env.get("FN3_FIXTURE_END_CLI_AFTER_MS").and_then(|v| v.parse().ok()) {
        return Duration::from_millis(ms);
    }
    let _ = env;
    Duration::ZERO
}

fn signal_after(queue: &mpsc::SyncSender<()>, wait: Duration, wake: &Arc<Wake>) -> bool {
    if wait.is_zero() {
        return signal(queue);
    }
    let (queue, wake) = (queue.clone(), wake.clone());
    thread::spawn(move || {
        thread::sleep(wait);
        signal(&queue);
        notify_wake(&wake);
    });
    true
}

fn write_child_stdin(
    mut stdin: Option<impl Write>,
    stdin_queue: mpsc::Receiver<Option<Vec<u8>>>,
    written: &AtomicUsize,
    stdin_lost: mpsc::SyncSender<()>,
) {
    while let Ok(message) = stdin_queue.recv() {
        match message {
            Some(bytes) => {
                let ok = stdin.as_mut().is_some_and(|pipe| pipe.write_all(&bytes).is_ok());
                written.fetch_sub(bytes.len(), Ordering::AcqRel);
                if !ok {
                    let _ = stdin_lost.send(());
                    break;
                }
            }
            None => drop(stdin.take()),
        }
    }
}

fn read_owner_socket(
    mut receive: TcpStream,
    lost_send: mpsc::SyncSender<()>,
    mut dispatch: impl FnMut(u8, Vec<u8>) -> bool,
) {
    while let Ok((kind, bytes)) = read_frame(&mut receive) {
        if !dispatch(kind, bytes) {
            break;
        }
    }
    let _ = lost_send.send(());
}

#[cfg(test)]
mod owner_loss_tests {
    use super::*;
    use std::net::{Shutdown, TcpListener};

    struct BrokenInput(Arc<AtomicUsize>);

    impl Write for BrokenInput {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            self.0.fetch_add(1, Ordering::AcqRel);
            Err(io::Error::from(io::ErrorKind::BrokenPipe))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn stdin_failure_and_owner_eof_both_signal_before_the_consumer_reads() {
        let wait = Duration::from_secs(5);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut owner = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        owner.set_write_timeout(Some(wait)).unwrap();
        let (relay, _) = listener.accept().unwrap();

        let (lost_send, lost) = owner_loss_channel();
        let stdin_lost = lost_send.clone();
        let (stdin_send, stdin_queue) = mpsc::sync_channel(1);
        let stdin_held = Arc::new(AtomicUsize::new(0));
        let written = stdin_held.clone();
        let writes = Arc::new(AtomicUsize::new(0));
        let input = BrokenInput(writes.clone());
        let (writer_done, writer_finished) = mpsc::sync_channel(1);
        let writer = thread::spawn(move || {
            write_child_stdin(Some(input), stdin_queue, &written, stdin_lost);
            writer_done.send(()).unwrap();
        });

        let queued = stdin_held.clone();
        let (reader_done, reader_finished) = mpsc::sync_channel(1);
        let reader = thread::spawn(move || {
            read_owner_socket(relay, lost_send, |kind, bytes| {
                assert_eq!(kind, 1);
                queued.fetch_add(bytes.len(), Ordering::AcqRel);
                stdin_send.send(Some(bytes)).unwrap();
                true
            });
            reader_done.send(()).unwrap();
        });

        write_frame(&mut owner, 1, b"synthetic stdin").unwrap();
        writer_finished.recv_timeout(wait).unwrap();
        writer.join().unwrap();
        assert_eq!(writes.load(Ordering::Acquire), 1);
        assert_eq!(stdin_held.load(Ordering::Acquire), 0);

        assert_eq!(reader_finished.try_recv(), Err(mpsc::TryRecvError::Empty));
        owner.shutdown(Shutdown::Write).unwrap();
        reader_finished.recv_timeout(wait).unwrap();
        reader.join().unwrap();

        assert_eq!(lost.try_recv(), Ok(()));
        assert_eq!(lost.try_recv(), Ok(()));
        assert_eq!(lost.try_recv(), Err(mpsc::TryRecvError::Disconnected));
    }

    /// P15: input for a CLI that is not reading it is capped without ever
    /// blocking the socket reader: a full queue or the byte cap ends the
    /// relay (false), and what was refused is not counted as held.
    #[test]
    fn p15_input_for_a_cli_that_is_not_reading_is_capped_and_never_blocks() {
        let held = AtomicUsize::new(0);
        let (queue, waiting) = mpsc::sync_channel(2);
        assert!(queue_child_input(&held, &queue, Some(vec![1; 10])));
        assert!(queue_child_input(&held, &queue, Some(vec![2; 10])));
        assert!(!queue_child_input(&held, &queue, Some(vec![3; 10])), "a full queue ends the relay");
        assert_eq!(held.load(Ordering::Acquire), 20);
        drop(waiting);
        assert!(!queue_child_input(&held, &queue, None), "a closed queue ends the relay");

        let (queue, _waiting) = mpsc::sync_channel(STDIN_QUEUE_FRAMES);
        let held = AtomicUsize::new(STDIN_HELD_MAX - 4);
        assert!(queue_child_input(&held, &queue, Some(vec![0; 4])));
        assert!(!queue_child_input(&held, &queue, Some(vec![0; 1])), "the byte cap ends the relay");
        assert_eq!(held.load(Ordering::Acquire), STDIN_HELD_MAX);
    }

    /// P15: Stop for the direct child is a signal; a second Stop while one
    /// waits neither blocks nor grows a queue.
    #[test]
    fn p15_end_child_is_one_waiting_signal() {
        let (send, receive) = mpsc::sync_channel(1);
        assert!(signal(&send));
        assert!(signal(&send));
        assert_eq!(receive.try_recv(), Ok(()));
        assert_eq!(receive.try_recv(), Err(mpsc::TryRecvError::Empty));
        drop(receive);
        assert!(!signal(&send));
        assert!(TURN_ANSWERS_QUEUED >= 1);
    }
}

fn run() -> io::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 4 || args[1] != "--agent-stdio" || args[3].len() != 64 {
        return Err(io::Error::other("invalid relay arguments"));
    }
    let token = (0..32)
        .map(|i| u8::from_str_radix(&args[3][i * 2..i * 2 + 2], 16).map_err(io::Error::other))
        .collect::<io::Result<Vec<_>>>()?;
    let mut socket = TcpStream::connect((
        Ipv4Addr::LOCALHOST,
        args[2].parse::<u16>().map_err(io::Error::other)?,
    ))?;
    socket.set_nodelay(true)?;
    socket.write_all(&token)?;
    socket.set_read_timeout(Some(STILL_STARTING))?;
    let (kind, setup) = read_frame(&mut socket)?;
    if kind != 0 {
        return Err(io::Error::other("invalid relay setup"));
    }
    let setup: serde_json::Value = serde_json::from_slice(&setup).map_err(io::Error::other)?;
    let observe_direct_child_exit = match setup.get("observeDirectChildExit") {
        None => false,
        Some(serde_json::Value::Bool(value)) => *value,
        _ => return Err(io::Error::other("invalid child-exit observation option")),
    };
    let retain_containment_after_exit = match setup.get("retainContainmentAfterExit") {
        None => false,
        Some(serde_json::Value::Bool(value)) => *value,
        _ => return Err(io::Error::other("invalid containment retention option")),
    };
    let report_listening_ports = match setup.get(listening_ports::SETUP_KEY) {
        None => false,
        Some(serde_json::Value::Bool(value)) => *value,
        _ => return Err(io::Error::other("invalid listening-ports option")),
    };
    if retain_containment_after_exit && !observe_direct_child_exit {
        return Err(io::Error::other("retention requires direct-child observation"));
    }
    let launch: Launch = serde_json::from_value(setup).map_err(io::Error::other)?;
    let mut command = Command::new(&launch.executable);
    command
        .args(&launch.args)
        .current_dir(&launch.cwd)
        .env_clear()
        .envs(&launch.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = codevalanche_process_supervisor::spawn_background(&mut command)?;
    let input = child.stdin.take();
    let (send, events) = mpsc::sync_channel::<(u8, Vec<u8>)>(64);
    let wake = Arc::new(Wake::default());
    for (kind, mut pipe) in [
        (
            1,
            Box::new(
                child
                    .stdout
                    .take()
                    .ok_or_else(|| io::Error::other("stdout"))?,
            ) as Box<dyn Read + Send>,
        ),
        (
            2,
            Box::new(
                child
                    .stderr
                    .take()
                    .ok_or_else(|| io::Error::other("stderr"))?,
            ) as Box<dyn Read + Send>,
        ),
    ] {
        let send = send.clone();
        let wake = wake.clone();
        thread::spawn(move || {
            let mut bytes = [0u8; OUTPUT_CHUNK];
            while let Ok(n) = pipe.read(&mut bytes) {
                if n == 0 {
                    break;
                }
                if send.send((kind, bytes[..n].to_vec())).is_err() {
                    break;
                }
                notify_wake(&wake);
            }
            notify_wake(&wake);
        });
    }
    write_frame(
        &mut socket,
        0,
        if retain_containment_after_exit {
            b"ready-child-exit-retain-v1".as_slice()
        } else if observe_direct_child_exit {
            b"ready-child-exit-v1".as_slice()
        } else {
            b"ready".as_slice()
        },
    )?;
    socket.set_read_timeout(None)?;
    let receive = socket.try_clone()?;
    let (lost_send, lost) = owner_loss_channel();
    // S37-05 (RV2 N2): the child's stdin has its own writer, so a CLI that
    // does not read its input never stops the reader below: turn requests
    // are still read and answered. Same order and same ending as before: a
    // failed write, or input after stdin was closed, ends the relay.
    // F3-V2 (RV2 N-b): what waits for the child is traced at every MiB, as
    // held output is. P15: it is capped without stopping the reader: past
    // STDIN_QUEUE_FRAMES / STDIN_HELD_MAX the relay ends (queue_child_input).
    let (stdin_send, stdin_queue) = mpsc::sync_channel::<Option<Vec<u8>>>(STDIN_QUEUE_FRAMES);
    let stdin_lost = lost_send.clone();
    let stdin_held = Arc::new(AtomicUsize::new(0));
    let written = stdin_held.clone();
    let stdin_wake = wake.clone();
    thread::spawn(move || {
        write_child_stdin(input, stdin_queue, &written, stdin_lost);
        notify_wake(&stdin_wake);
    });
    // S4: a retained CLI outlives its turns, so its owner can ask for one
    // turn's processes (counted, or ended) without closing the Job. S37-01:
    // the answer has its own queue, written before any waiting output, so a
    // full output queue never holds it back. S37-02: it echoes the request's
    // number.
    let (control_send, control) = mpsc::sync_channel::<Vec<u8>>(TURN_ANSWERS_QUEUED);
    let turn_control = retain_containment_after_exit.then(|| (control_send, child.id()));
    // n10 NATIV / B2-stop3: the owner's Stop for a one-shot CLI ends only
    // the direct child; its descendants stay in this Job (retained only).
    let (end_child_send, end_child) = mpsc::sync_channel::<()>(1);
    // The owner reads the current set of listeners, so a newer snapshot can
    // replace a waiting one while the socket writer is busy.
    let ports = Arc::new(PendingPortReport::default());
    if report_listening_ports {
        let pending = Arc::downgrade(&ports);
        let root = child.id();
        let ports_wake = wake.clone();
        thread::spawn(move || {
            let mut last = Vec::new();
            let mut unchanged: u32 = 0;
            while pending.strong_count() != 0 {
                if let Some(now) = listening_ports::own_job_listeners(root) {
                    if now != last {
                        if !publish_port_report(&pending, &now) {
                            return;
                        }
                        notify_wake(&ports_wake);
                        last = now;
                        unchanged = 0;
                    } else {
                        unchanged = unchanged.saturating_add(1);
                    }
                }
                let pause = if unchanged < 10 {
                    Duration::from_secs(1)
                } else {
                    Duration::from_secs(5)
                };
                thread::sleep(pause);
            }
        });
    }
    let owner_wake = wake.clone();
    let end_after = end_cli_after(&launch.env);
    thread::spawn(move || {
        let owner_wake_inner = owner_wake.clone();
        read_owner_socket(receive, lost_send, move |kind, bytes| {
            let handled = match kind {
                turn_processes::FRAME => {
                    let Some((answers, root)) = &turn_control else { return false };
                    let answered = owner_wake_inner.clone();
                    turn_processes::serve(&bytes, *root, turn_processes::count, answers, move || notify_wake(&answered))
                }
                1 => queue_child_input(&stdin_held, &stdin_send, Some(bytes)),
                END_DIRECT_CHILD if retain_containment_after_exit && bytes.is_empty() => signal_after(&end_child_send, end_after, &owner_wake_inner),
                2 if bytes.is_empty() => queue_child_input(&stdin_held, &stdin_send, None),
                _ => false,
            };
            if handled && kind != 1 && kind != 2 {
                notify_wake(&owner_wake_inner);
            }
            handled
        });
        notify_wake(&owner_wake);
    });
    drop(send);
    let status = until_the_cli_exits(&mut child, &wake, |child| {
        let more = flush(&mut socket, &control, &ports, &events)?;
        if lost.try_recv().is_ok() {
            end_own_group_when_owner_is_gone();
            let _ = child.kill();
        }
        if end_child.try_recv().is_ok() {
            end_cli(child);
        }
        Ok(more)
    })?;
    if observe_direct_child_exit {
        write_frame(&mut socket, 4, &status.code().unwrap_or(1).to_le_bytes())?;
    }
    if retain_containment_after_exit {
        // EOF and the root CLI's exit do not release its descendants. This
        // helper stays inside the same Job until its owner closes or stops it.
        loop {
            let more = flush(&mut socket, &control, &ports, &events)?;
            match lost.try_recv() {
                Ok(()) | Err(mpsc::TryRecvError::Disconnected) => {
                    end_own_group_when_owner_is_gone();
                    break;
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
            if !more {
                wait_for_wake(&wake, QUIET);
            }
        }
        return Ok(());
    }
    for (kind, bytes) in events {
        write_frame(&mut socket, kind, &bytes)?;
    }
    write_frame(&mut socket, 3, &status.code().unwrap_or(1).to_le_bytes())?;
    // Windows resets a connection its process left open, and an owner that had
    // not read everything yet lost the CLI's last output and its exit.
    let _ = socket.shutdown(std::net::Shutdown::Write);
    Ok(())
}
type PendingPortReport = Mutex<Option<Vec<u8>>>;

fn publish_port_report(
    pending: &Weak<PendingPortReport>,
    listening: &[listening_ports::Listening],
) -> bool {
    let Some(pending) = pending.upgrade() else { return false };
    let frame = listening_ports::encode(listening);
    *pending.lock().unwrap_or_else(|e| e.into_inner()) = Some(frame);
    true
}

fn take_port_report(pending: &PendingPortReport) -> Option<Vec<u8>> {
    pending.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// Send the latest port snapshot, then give turn answers priority over waiting
/// output. Check for more answers between output frames (S37-01).
fn flush(
    socket: &mut TcpStream,
    control: &mpsc::Receiver<Vec<u8>>,
    ports: &PendingPortReport,
    events: &mpsc::Receiver<(u8, Vec<u8>)>,
) -> io::Result<bool> {
    if let Some(listening) = take_port_report(ports) {
        write_frame(socket, listening_ports::FRAME, &listening)?;
    }
    // Even a continuously refilled pipe must return to the Stop and owner
    // checks. Count control traffic too, retaining its priority.
    for _ in 0..256 {
        if let Ok(answer) = control.try_recv() {
            write_frame(socket, turn_processes::FRAME, &answer)?;
            continue;
        }
        match events.try_recv() {
            Ok((kind, bytes)) => write_frame(socket, kind, &bytes)?,
            Err(_) => return Ok(false),
        }
    }
    Ok(true)
}
fn main() {
    if let Some((workspace, command_folder)) = codevalanche_agent_process::codex_delete_guard::arguments() {
        codevalanche_agent_process::codex_delete_guard::run(&workspace, command_folder);
        return;
    }
    match codevalanche_agent_process::heavy_commands::run_if_shim() {
        Ok(Some(code)) => std::process::exit(code),
        Ok(None) => {},
        Err(_) => std::process::exit(1),
    }
    if run().is_err() {
        std::process::exit(74);
    }
}

#[cfg(test)]
mod exit_tests;
#[cfg(test)]
mod tests {
    use super::*;
    use listening_ports::Listening;

    #[test]
    fn cli_pressure_yields_to_stop_before_draining_an_entire_burst() {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut relay = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut owner, _) = listener.accept().unwrap();
        let (send, events) = mpsc::sync_channel(1024);
        let (answer, replies) = mpsc::sync_channel(1);
        answer.send(vec![5]).unwrap();
        for n in 0..1024 {
            send.send((1, vec![n as u8])).unwrap();
        }
        let reader = thread::spawn(move || {
            assert_eq!(read_frame(&mut owner).unwrap(), (turn_processes::FRAME, vec![5]));
            let mut n = 0;
            while let Ok((kind, bytes)) = read_frame(&mut owner) {
                assert_eq!((kind, bytes), (1, vec![n as u8]));
                n += 1;
            }
            n
        });
        flush(&mut relay, &replies, &PendingPortReport::default(), &events).unwrap();
        drop(relay);
        let delivered = reader.join().unwrap();
        eprintln!("output before next stop check={delivered}");
        assert!((1..=256).contains(&delivered));
        assert_eq!(delivered + events.try_iter().count(), 1024);
    }

    #[test]
    fn port_reports_keep_one_current_snapshot_including_the_final_empty_set() {
        let pending = Arc::new(PendingPortReport::default());
        let observer = Arc::downgrade(&pending);
        let mut row = Listening { pid: 7, port: 3000, ipv6: false };
        for port in 3000..8000 {
            row.port = port;
            assert!(publish_port_report(&observer, &[row]));
        }
        let bytes = take_port_report(&pending).unwrap();
        assert_eq!(listening_ports::decode(&bytes), Some(vec![row]));
        assert_eq!(take_port_report(&pending), None);

        assert!(publish_port_report(&observer, &[row]));
        assert!(publish_port_report(&observer, &[]));
        assert_eq!(take_port_report(&pending), Some(Vec::new()));
        assert_eq!(take_port_report(&pending), None);
    }

    #[test]
    fn port_reports_end_on_relay_disconnect_even_with_a_pending_snapshot() {
        let pending = Arc::new(PendingPortReport::default());
        let observer = Arc::downgrade(&pending);
        assert!(publish_port_report(&observer, &[]));
        drop(pending);
        assert!(!publish_port_report(&observer, &[]));
    }
}

//! A real ConPTY session whose lifecycle cannot leak.
//!
//! The containment design, and why it is shaped this way:
//!
//! The Electron shell's TypeScript runtime (`pty-runtime.cjs`, deleted) cleaned up
//! by RUNNING CODE at close time — `taskkill /PID <pid> /T /F`. That is correct
//! and careful, but it is *cooperative*: it only collects the tree if the
//! Electron main process is still alive to execute it, and `/T` only walks live
//! parent-child links, so a grandchild that already detached is missed. A crash,
//! a `taskkill /F` on the app, or a power-user's Task Manager "End task" runs no
//! cleanup at all.
//!
//! This host moves the guarantee into the kernel instead:
//!   - a **containment job** owns the host process itself and therefore every
//!     process it spawns, including the `conhost.exe` that backs each ConPTY;
//!   - a **session job** nests inside it, one per PTY, so a single `Close` can
//!     collect exactly one shell tree;
//!   - both carry `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so when the last handle
//!     closes — including because the kernel closed it while destroying a
//!     violently-killed host — every process inside dies. No code has to run.
//!   - the child is created **suspended** and resumed only after it is inside
//!     the job, so it cannot spawn a grandchild during the assignment window.
//!
//! If containment cannot be established, `spawn` refuses. A PTY without
//! containment is exactly the thing this module exists to prevent.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use codevalanche_pty_protocol::{HostMessage, MAX_OUTPUT_CHUNK_BYTES};

use crate::process_list::{is_same_command, read_again, still_running, Created, ProcessIdentity};
use crate::registry::{ManagedSession, SessionStatsView};
use crate::ring::BoundedOutputRing;
use crate::win::*;

/// Raw Win32 handles are `!Send` in Rust. They are, in fact, process-wide
/// kernel handles; moving one to another thread of the SAME process is sound.
#[derive(Clone, Copy)]
struct SendHandle(HANDLE);
// SAFETY: a HANDLE is an index into the process-wide handle table. Every use
// site below is a Win32 call that is documented as thread-safe for the handle
// types involved (pipes, processes, jobs, pseudoconsoles).
unsafe impl Send for SendHandle {}
// SAFETY: sharing this opaque process-wide handle does not dereference it or
// access Rust-owned memory. Native lifetime races with close remain unresolved.
unsafe impl Sync for SendHandle {}

/// The sink the session emits protocol frames through.
pub type FrameSink = Arc<dyn Fn(HostMessage) + Send + Sync>;

#[derive(Debug, PartialEq, Eq)]
pub enum SpawnError {
    /// The pseudoconsole, its pipes, or the process could not be created.
    Spawn,
    /// Containment could not be established. Refused BEFORE any child ran.
    Containment,
}

struct Shared {
    ring: Mutex<BoundedOutputRing>,
    signal: Condvar,
    reader_finished: AtomicBool,
    emitter_finished: AtomicBool,
    emitter_should_stop: AtomicBool,
    sequence: AtomicU64,
}

pub struct PtySession {
    session_id: String,
    pid: u32,
    hpcon: Mutex<HPCON>,
    input_write: Mutex<HANDLE>,
    output_read: SendHandle,
    session_job: SendHandle,
    process: SendHandle,
    shared: Arc<Shared>,
    alive: Arc<AtomicBool>,
    closed: AtomicBool,
    /// The command the last Ctrl+C reached, until a line is sent: what the
    /// forced stop may kill. `None` when there was none or it was not readable.
    interrupted: Mutex<Option<Vec<ProcessIdentity>>>,
}

impl PtySession {
    fn set_interrupted(&self, command: Option<Vec<ProcessIdentity>>) {
        *self
            .interrupted
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = command;
    }

    /// The processes the shell itself started and that still run, in order.
    fn running_command(&self) -> Option<Vec<ProcessIdentity>> {
        read_again(|| {
            let members = job_process_ids(self.session_job.0)?;
            let children = child_process_ids(self.pid)?;
            still_running(children.into_iter().filter(|pid| members.contains(pid)), process_created)
        })
    }

    #[expect(
        clippy::expect_used,
        reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
    )]
    fn close_pseudoconsole(&self) {
        let mut hpcon = self.hpcon.lock().expect("hpcon mutex poisoned");
        if !hpcon.is_null() {
            // The dedicated reader continues draining while ConPTY closes.
            // Neither it nor the emitter needs this handle mutex.
            // SAFETY: the session owns HPCON; this mutex guards its single
            // closure and the null marker every competing closer checks.
            unsafe { ClosePseudoConsole(*hpcon) };
            *hpcon = std::ptr::null_mut();
        }
    }
}

// SAFETY: every field is either already Sync, or a handle guarded by a Mutex,
// or a SendHandle whose safety is argued above.
unsafe impl Send for PtySession {}
// SAFETY: Rust-owned mutable state uses mutexes or atomics, and SendHandle
// fields are opaque process-wide handles. This does not settle native handle
// lifetime races between explicit close and the reader/reaper threads.
unsafe impl Sync for PtySession {}

/// THE containment primitive, isolated into one function so the guarantee has
/// exactly one line to delete. Neutering `LimitFlags` here is the
/// delete-the-line drill for the whole lane: without it, a violently killed
/// host leaves live shells behind.
#[allow(clippy::field_reassign_with_default)]
fn kill_on_close_limits() -> JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    limits
}

/// Every live process currently assigned to `job`.
///
/// `None` means the job could not be read — never "the job is empty", because
/// an escalation that cannot tell those apart reports success for having done
/// nothing. The fixed storage holds up to 4096 IDs; an incomplete or larger
/// result is refused, so a growing job cannot silently truncate the kill list.
fn job_process_ids(job: HANDLE) -> Option<Vec<u32>> {
    #[repr(C)]
    struct ProcessList {
        assigned: DWORD,
        listed: DWORD,
        ids: [usize; 4096],
    }
    let mut buffer = ProcessList {
        assigned: 0,
        listed: 0,
        ids: [0; 4096],
    };
    let bytes = DWORD::try_from(std::mem::size_of::<ProcessList>()).ok()?;
    // SAFETY: repr(C) matches two DWORDs followed by ULONG_PTR IDs; the entire
    // initialized, aligned buffer is writable for the supplied size. The
    // session owns job; a concurrent close race remains a native-risk concern.
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicProcessIdList,
            std::ptr::from_mut(&mut buffer).cast(),
            bytes,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return None;
    }
    crate::process_list::process_ids(buffer.assigned, buffer.listed, &buffer.ids)
}

/// Every process whose parent is `parent`. `None` when the list is unreadable.
fn child_process_ids(parent: u32) -> Option<Vec<u32>> {
    // SAFETY: the snapshot takes no pointers; a valid handle is owned here and
    // closed once below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return None;
    }
    let mut entry = PROCESSENTRY32W {
        dwSize: DWORD::try_from(std::mem::size_of::<PROCESSENTRY32W>()).unwrap_or(0),
        cntUsage: 0,
        th32ProcessID: 0,
        th32DefaultHeapID: 0,
        th32ModuleID: 0,
        cntThreads: 0,
        th32ParentProcessID: 0,
        pcPriClassBase: 0,
        dwFlags: 0,
        szExeFile: [0; 260],
    };
    let mut children = Vec::new();
    // SAFETY: entry is a writable, fully initialised record that names its own
    // size, and the snapshot stays open for the whole walk.
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) };
    let readable = more != 0;
    while more != 0 {
        if entry.th32ParentProcessID == parent {
            children.push(entry.th32ProcessID);
        }
        // SAFETY: as above.
        more = unsafe { Process32NextW(snapshot, &mut entry) };
    }
    // SAFETY: the owned snapshot handle, closed exactly once.
    unsafe { CloseHandle(snapshot) };
    readable.then_some(children)
}

/// When this process was created, which its number alone does not say.
fn process_created(pid: u32) -> Created {
    let mut times = [FILETIME::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    // SAFETY: a non-NULL handle is owned until CloseHandle, and the four
    // outputs are distinct writable records.
    let read = unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            // Only this answer says that nothing has that number.
            return if GetLastError() == ERROR_INVALID_PARAMETER { Created::Ended } else { Created::Unreadable };
        }
        let read = GetProcessTimes(handle, created, exited, kernel, user);
        CloseHandle(handle);
        read
    };
    if read == 0 {
        return Created::Unreadable;
    }
    Created::At(u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime))
}

/// Creates a job object whose closure kills everything inside it.
fn create_kill_on_close_job() -> Option<HANDLE> {
    // SAFETY: a NULL name and NULL attributes request an unnamed job with
    // default security, which is the documented usage.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return None;
    }
    let limits = kill_on_close_limits();
    // SAFETY: `limits` is a correctly-shaped, fully-initialised
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION and its length is passed exactly.
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            DWORD::try_from(std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()).ok()?,
        )
    };
    if configured == 0 {
        // Fail closed: an unconfigured job is a job that leaks.
        // SAFETY: `job` is a live handle we own and are abandoning.
        unsafe { CloseHandle(job) };
        return None;
    }
    Some(job)
}

/// Puts the HOST process into a kill-on-close job, so that everything the host
/// ever spawns — `conhost.exe` included — dies with it. Returns the job handle,
/// which the caller must hold for the process lifetime: dropping it is what
/// arms the guarantee.
pub fn establish_containment() -> Option<HANDLE> {
    let job = create_kill_on_close_job()?;
    // SAFETY: GetCurrentProcess returns a pseudo-handle valid for this call.
    let assigned = unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) };
    if assigned == 0 {
        // SAFETY: abandoning a job we own and that contains nothing.
        unsafe { CloseHandle(job) };
        return None;
    }
    Some(job)
}

/// The host's own console control handler. It HANDLES every event and does
/// nothing, so a Ctrl+C on whatever console the host may itself be attached to
/// cannot kill the process that owns every live shell. It is per-process and is
/// NOT inherited — children get their own default handling, which is exactly
/// what `enable_ctrl_c_for_children` restores below.
extern "system" fn host_ignores_console_control(_event: DWORD) -> BOOL {
    1
}

/// MAKES CTRL+C REACHABLE BY THE CHILD. Delete this and `interrupt()` goes back
/// to being an acknowledged no-op.
///
/// `SetConsoleCtrlHandler(NULL, TRUE)` sets a process attribute meaning "ignore
/// Ctrl+C", and Windows documents that attribute as INHERITED BY CHILD
/// PROCESSES. Codevalanche's PTY host is launched by the desktop shell, which is
/// itself launched by a chain nobody here controls; if anything in that chain
/// ever set the attribute, every shell this host spawns inherits it, the
/// pseudoconsole faithfully turns the 0x03 byte into a Ctrl+C, and every process
/// on the console ignores it. Measured on 2026-09-03 against a real ConPTY: with
/// the inherited attribute, `ping -n 30` survived 0x03, `GenerateConsoleCtrlEvent`
/// from a helper attached to the same pseudoconsole, and Ctrl+Break — 8 further
/// replies, no `^C`, no prompt. With one `SetConsoleCtrlHandler(NULL, FALSE)`
/// before the spawn, the SAME 0x03 write stopped the child on the first reply
/// and printed `^C`.
///
/// So the host does two things, once, before any child exists:
///   1. clears the inherited "ignore Ctrl+C" attribute, so the shells it spawns
///      have NORMAL Ctrl+C handling — the attribute they inherit is now the
///      right one;
///   2. installs a real handler for itself, so restoring normal processing
///      cannot make the host killable by a console it did not ask to join.
///
/// Called from `spawn`, not from `main`, so that EVERY caller — the binary,
/// the integration tests and any future embedder — gets the guarantee rather
/// than only the one that remembered.
pub fn enable_ctrl_c_for_children() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // SAFETY: both calls take documented arguments and only mutate this
        // process's console-control state.
        unsafe {
            SetConsoleCtrlHandler(Some(host_ignores_console_control), 1);
            SetConsoleCtrlHandler(None, 0);
        }
    });
}

fn coord(cols: u16, rows: u16) -> COORD {
    COORD {
        X: cols as i16,
        Y: rows as i16,
    }
}

/// True when every `(NAME, VALUE)` pair can be represented in a
/// `CreateProcessW` environment block. An empty name or a `=` inside a name
/// would produce an entry no reader can parse back, and an embedded NUL would
/// silently TRUNCATE the block — everything after it would vanish from the
/// child's environment without anyone being told. Refused instead.
pub fn environment_entries_are_valid(env: &[(String, String)]) -> bool {
    env.iter().all(|(name, value)| {
        !name.is_empty() && !name.contains('=') && !name.contains('\0') && !value.contains('\0')
    })
}

/// Builds a `CREATE_UNICODE_ENVIRONMENT` block carrying EXACTLY `env`.
///
/// This function is the security seam of the session's environment: the block
/// it returns is ALWAYS passed to `CreateProcessW`, never `NULL`, because
/// `lpEnvironment = NULL` means "inherit the host's entire environment" — and
/// the host's environment is Codevalanche's environment, provider credentials
/// included. The TypeScript runtime closed exactly that leak with its env
/// allow-list (`pty-ipc.cjs`); a Rust-backed session goes through here so the
/// same declaration — an explicit, bounded list — is the only door. The empty
/// list therefore builds an EMPTY block (two terminating NULs), not a fallback.
///
/// Entries are sorted case-insensitively by name, which the environment-block
/// contract requires for `GetEnvironmentVariable` to behave in the child.
pub fn build_environment_block(env: &[(String, String)]) -> Vec<u16> {
    let mut entries: Vec<&(String, String)> = env.iter().collect();
    entries.sort_by_key(|(name, _)| name.to_uppercase());
    let mut block: Vec<u16> = Vec::new();
    for (name, value) in entries {
        block.extend(format!("{name}={value}").encode_utf16());
        block.push(0);
    }
    // Block terminator. An empty environment is a block of zero strings and is
    // still terminated: two NULs, so the OS reads "no entries", not "inherit".
    block.push(0);
    if block.len() == 1 {
        block.push(0);
    }
    block
}

#[allow(clippy::too_many_arguments)]
pub fn spawn(
    session_id: String,
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    cols: u16,
    rows: u16,
    env: &[(String, String)],
    sink: FrameSink,
) -> Result<Arc<PtySession>, SpawnError> {
    // The dispatcher refuses malformed entries with a typed error before it
    // gets here; this second check is the fail-closed backstop for any future
    // caller that skips it. A block built from a malformed entry would be a
    // silently different environment than the one declared.
    if !environment_entries_are_valid(env) {
        return Err(SpawnError::Spawn);
    }
    let startup_info_bytes =
        DWORD::try_from(std::mem::size_of::<STARTUPINFOEXW>()).map_err(|_| SpawnError::Spawn)?;
    // Before the child exists, because the attribute it settles is inherited AT
    // CREATION and cannot be changed from outside afterwards.
    enable_ctrl_c_for_children();
    // Containment first. If the session job cannot be built, nothing is spawned.
    let session_job = create_kill_on_close_job().ok_or(SpawnError::Containment)?;

    let mut input_read: HANDLE = INVALID_HANDLE_VALUE;
    let mut input_write: HANDLE = INVALID_HANDLE_VALUE;
    let mut output_read: HANDLE = INVALID_HANDLE_VALUE;
    let mut output_write: HANDLE = INVALID_HANDLE_VALUE;
    let mut hpcon: HPCON = std::ptr::null_mut();

    // SAFETY: output pointers target initialized local handles and C-layout
    // Win32 records whose integer/pointer fields permit all-zero bits. The
    // attribute list uses aligned u64 storage for the OS-reported byte size;
    // it remains initialized until DeleteProcThreadAttributeList. UTF-16
    // command/cwd/environment buffers are NUL-terminated and live through
    // CreateProcessW. Every handle is transferred to one owner or closed on
    // the error path; the suspended child cannot run before job assignment.
    unsafe {
        let cleanup_and_fail = |handles: &[HANDLE], job: HANDLE| {
            for handle in handles {
                if !handle.is_null() && *handle != INVALID_HANDLE_VALUE {
                    CloseHandle(*handle);
                }
            }
            CloseHandle(job);
        };

        if CreatePipe(&mut input_read, &mut input_write, std::ptr::null(), 0) == 0 {
            cleanup_and_fail(&[], session_job);
            return Err(SpawnError::Spawn);
        }
        if CreatePipe(&mut output_read, &mut output_write, std::ptr::null(), 0) == 0 {
            cleanup_and_fail(&[input_read, input_write], session_job);
            return Err(SpawnError::Spawn);
        }

        if CreatePseudoConsole(coord(cols, rows), input_read, output_write, 0, &mut hpcon) != 0 {
            cleanup_and_fail(
                &[input_read, input_write, output_read, output_write],
                session_job,
            );
            return Err(SpawnError::Spawn);
        }
        // ConPTY duplicated the ends it needs; ours would otherwise keep the
        // pipes alive after the child is gone and hang the reader forever.
        CloseHandle(input_read);
        CloseHandle(output_write);

        // Extended startup info carrying the pseudoconsole attribute.
        let mut attribute_size: usize = 0;
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut attribute_size);
        // PROC_THREAD_ATTRIBUTE_LIST is a pointer-bearing structure and must be
        // pointer-aligned. A `Vec<u8>` has alignment 1, and the misaligned list
        // is accepted by every call in the sequence — then silently fails to
        // attach the pseudoconsole, so the child inherits the host's stdio and
        // reports "redirected" instead of "terminal". Allocating in u64 words
        // is what makes the attribute actually take effect.
        let mut attribute_storage = vec![0u64; attribute_size.div_ceil(8).max(1)];
        let attribute_list = attribute_storage.as_mut_ptr() as *mut c_void;
        if InitializeProcThreadAttributeList(attribute_list, 1, 0, &mut attribute_size) == 0 {
            ClosePseudoConsole(hpcon);
            cleanup_and_fail(&[input_write, output_read], session_job);
            return Err(SpawnError::Spawn);
        }
        if UpdateProcThreadAttribute(
            attribute_list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
            hpcon,
            std::mem::size_of::<HPCON>(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        ) == 0
        {
            DeleteProcThreadAttributeList(attribute_list);
            ClosePseudoConsole(hpcon);
            cleanup_and_fail(&[input_write, output_read], session_job);
            return Err(SpawnError::Spawn);
        }

        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = startup_info_bytes;
        startup.lpAttributeList = attribute_list;

        // THE non-obvious part of ConPTY, and the difference between a real
        // terminal and an elaborate pipe.
        //
        // This host's OWN stdio is redirected — it speaks NDJSON over stdin and
        // stdout, always. `CreateProcessW` propagates the parent's standard
        // handles into a console child even with bInheritHandles = FALSE, and
        // those propagated handles WIN over the pseudoconsole. The child then
        // attaches to the ConPTY (conhost even emits its attach sequence) while
        // its stdout still points at the host's stdout pipe: it reports
        // `IsOutputRedirected = True`, its output never reaches the PTY, and
        // the raw bytes corrupt the host's own NDJSON stream.
        //
        // Declaring STARTF_USESTDHANDLES with NULL handles says "this child
        // inherits no standard handles", which makes the console layer hand it
        // the pseudoconsole's own handles instead. Microsoft's EchoCon sample
        // never needs this because it runs attached to a real console; every
        // stdio-protocol host does.
        startup.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = std::ptr::null_mut();
        startup.StartupInfo.hStdOutput = std::ptr::null_mut();
        startup.StartupInfo.hStdError = std::ptr::null_mut();

        let mut command_line = wide(&build_command_line(command, args));
        let working_directory = cwd.map(wide);
        // ALWAYS an explicit block, never NULL. NULL here means "the child
        // inherits the host's whole environment" — the exact credential leak
        // the env allow-list exists to prevent. See build_environment_block.
        let mut environment_block = build_environment_block(env);
        let mut process_information: PROCESS_INFORMATION = std::mem::zeroed();

        // CREATE_SUSPENDED closes the containment race: without it the child
        // could fork a grandchild in the microseconds before it joins the job,
        // and that grandchild would survive every guarantee below.
        let created = CreateProcessW(
            std::ptr::null(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0, // no handle inheritance: the pseudoconsole attribute is the channel
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
            environment_block.as_mut_ptr() as *mut c_void,
            working_directory
                .as_ref()
                .map(|value| value.as_ptr())
                .unwrap_or(std::ptr::null()),
            &mut startup,
            &mut process_information,
        );
        DeleteProcThreadAttributeList(attribute_list);
        if created == 0 {
            ClosePseudoConsole(hpcon);
            cleanup_and_fail(&[input_write, output_read], session_job);
            return Err(SpawnError::Spawn);
        }

        if AssignProcessToJobObject(session_job, process_information.hProcess) == 0 {
            // Refuse rather than run an uncontained shell: kill what we made.
            TerminateProcess(process_information.hProcess, 1);
            CloseHandle(process_information.hThread);
            CloseHandle(process_information.hProcess);
            ClosePseudoConsole(hpcon);
            cleanup_and_fail(&[input_write, output_read], session_job);
            return Err(SpawnError::Containment);
        }

        ResumeThread(process_information.hThread);
        CloseHandle(process_information.hThread);

        let shared = Arc::new(Shared {
            ring: Mutex::new(BoundedOutputRing::new(
                codevalanche_pty_protocol::MAX_SESSION_BUFFER_BYTES,
            )),
            signal: Condvar::new(),
            reader_finished: AtomicBool::new(false),
            emitter_finished: AtomicBool::new(false),
            emitter_should_stop: AtomicBool::new(false),
            sequence: AtomicU64::new(0),
        });
        let session = Arc::new(PtySession {
            session_id: session_id.clone(),
            pid: process_information.dwProcessId,
            hpcon: Mutex::new(hpcon),
            input_write: Mutex::new(input_write),
            output_read: SendHandle(output_read),
            session_job: SendHandle(session_job),
            process: SendHandle(process_information.hProcess),
            shared: Arc::clone(&shared),
            alive: Arc::new(AtomicBool::new(true)),
            closed: AtomicBool::new(false),
            interrupted: Mutex::new(None),
        });

        start_reader_thread(SendHandle(output_read), Arc::clone(&shared));
        start_emitter_thread(session_id.clone(), Arc::clone(&shared), Arc::clone(&sink));
        start_reaper_thread(Arc::clone(&session), sink);

        Ok(session)
    }
}

/// Drains the pseudoconsole as fast as the OS will give it up. This thread
/// must NEVER block on the client — that is what the bounded ring is for.
#[expect(
    clippy::expect_used,
    reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
)]
fn start_reader_thread(output_read: SendHandle, shared: Arc<Shared>) {
    std::thread::spawn(move || {
        // Bind the whole wrapper: edition-2021 disjoint capture would otherwise
        // capture the raw `*mut c_void` field, which is not `Send`.
        let output_read = output_read;
        const READ_BYTES: DWORD = 64 * 1024;
        let mut buffer = vec![0u8; READ_BYTES as usize];
        loop {
            let mut read: DWORD = 0;
            // SAFETY: buffer has READ_BYTES writable bytes and read points to
            // the initialized count output. The session owns output_read;
            // concurrent close during this native read remains unresolved.
            let ok = unsafe {
                ReadFile(
                    output_read.0,
                    buffer.as_mut_ptr(),
                    READ_BYTES,
                    &mut read,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 || read == 0 {
                break;
            }
            {
                let mut ring = shared.ring.lock().expect("ring mutex poisoned");
                let Some(bytes) = buffer.get(..read as usize) else {
                    break;
                };
                ring.push(bytes);
            }
            shared.signal.notify_all();
        }
        let _ring = shared.ring.lock().expect("ring mutex poisoned");
        shared.reader_finished.store(true, Ordering::SeqCst);
        shared.signal.notify_all();
    });
}

/// Turns ring contents into `Output` frames. Separated from the reader so that
/// a slow or stopped client applies backpressure to THIS thread only, where it
/// is absorbed by eviction instead of stalling the child.
#[expect(
    clippy::expect_used,
    reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
)]
fn start_emitter_thread(session_id: String, shared: Arc<Shared>, sink: FrameSink) {
    struct Finished(Arc<Shared>);
    impl Drop for Finished {
        #[expect(
            clippy::expect_used,
            reason = "ring poisoning indicates the internal output invariant already failed"
        )]
        fn drop(&mut self) {
            let _ring = self.0.ring.lock().expect("ring mutex poisoned");
            self.0.emitter_finished.store(true, Ordering::SeqCst);
            self.0.signal.notify_all();
        }
    }
    std::thread::spawn(move || {
        let _finished = Finished(Arc::clone(&shared));
        loop {
            let chunk = {
                let mut ring = shared.ring.lock().expect("ring mutex poisoned");
                loop {
                    if shared.emitter_should_stop.load(Ordering::SeqCst) {
                        return;
                    }
                    if let Some(chunk) = ring.drain(MAX_OUTPUT_CHUNK_BYTES) {
                        break Some(chunk);
                    }
                    if shared.reader_finished.load(Ordering::SeqCst) {
                        return;
                    }
                    let (guard, _timeout) = shared
                        .signal
                        .wait_timeout(ring, Duration::from_millis(50))
                        .expect("ring mutex poisoned");
                    ring = guard;
                }
            };
            let Some(chunk) = chunk else { return };
            let seq = shared.sequence.fetch_add(1, Ordering::SeqCst);
            sink(HostMessage::Output {
                session_id: session_id.clone(),
                seq,
                data_base64: codevalanche_pty_protocol::base64::encode(&chunk.data),
                dropped_before: chunk.dropped_before,
            });
        }
    });
}

/// Natural exit follows reader EOF AND completed frame delivery. An empty ring
/// alone is not completion: its last chunk may still be blocked in the sink.
/// Explicit close or host termination remains the cancellation authority.
#[expect(
    clippy::expect_used,
    reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
)]
fn start_reaper_thread(session: Arc<PtySession>, sink: FrameSink) {
    std::thread::spawn(move || {
        let process = session.process;
        let shared = &session.shared;
        // SAFETY: process is the session-owned process handle. A concurrent
        // explicit close during this pending native wait remains unresolved;
        // no Rust memory is passed to WaitForSingleObject.
        unsafe { WaitForSingleObject(process.0, INFINITE) };
        let mut code: DWORD = 0;
        // SAFETY: code is a live writable DWORD for the output. The handle is
        // session-owned; its concurrent-close risk also applies to this query.
        let exit_code = if unsafe { GetExitCodeProcess(process.0, &mut code) } != 0 {
            Some(code)
        } else {
            None
        };
        session.alive.store(false, Ordering::SeqCst);
        // ConPTY can keep its output pipe open after the child has exited.
        // Closing it while the independent reader drains establishes real EOF.
        session.close_pseudoconsole();
        let mut ring = shared.ring.lock().expect("ring mutex poisoned");
        while !shared.emitter_should_stop.load(Ordering::SeqCst)
            && !(shared.reader_finished.load(Ordering::SeqCst)
                && shared.emitter_finished.load(Ordering::SeqCst))
        {
            ring = shared.signal.wait(ring).expect("ring mutex poisoned");
        }
        drop(ring);
        sink(HostMessage::Exited {
            session_id: session.session_id.clone(),
            exit_code,
        });
    });
}

impl ManagedSession for PtySession {
    fn session_id(&self) -> &str {
        &self.session_id
    }

    fn pid(&self) -> u32 {
        self.pid
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && !self.closed.load(Ordering::SeqCst)
    }

    #[expect(
        clippy::expect_used,
        reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
    )]
    fn stats(&self) -> SessionStatsView {
        let alive = self.is_alive();
        let ring = self.shared.ring.lock().expect("ring mutex poisoned");
        SessionStatsView {
            alive,
            total_bytes_from_child: ring.total_bytes(),
            delivered_bytes: ring.delivered_bytes(),
            dropped_bytes: ring.dropped_bytes(),
            buffered_bytes: ring.buffered_bytes() as u64,
            peak_buffered_bytes: ring.peak_buffered_bytes() as u64,
            buffer_capacity_bytes: ring.capacity() as u64,
        }
    }

    /// Delivers keystrokes. Refuses before touching the handle if the session
    /// is not alive — writing into a closed session's handle is exactly how a
    /// recycled kernel handle receives someone else's input.
    #[expect(
        clippy::expect_used,
        reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
    )]
    #[expect(
        clippy::cast_possible_truncation,
        reason = "wire payloads are capped at 1 MiB, within DWORD; direct oversized library calls remain an unresolved boundary risk"
    )]
    fn write_bytes(&self, bytes: &[u8]) -> bool {
        if !self.is_alive() {
            return false;
        }
        if codevalanche_pty_protocol::sends_a_line(bytes) {
            self.set_interrupted(None);
        }
        let handle = self.input_write.lock().expect("input mutex poisoned");
        if *handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut written: DWORD = 0;
        // SAFETY: the handle is guarded by the mutex we hold and is still open;
        // `bytes` outlives the call.
        let ok = unsafe {
            WriteFile(
                *handle,
                bytes.as_ptr(),
                bytes.len() as DWORD,
                &mut written,
                std::ptr::null_mut(),
            )
        };
        ok != 0
    }

    /// Retunes the pseudoconsole viewport. A dead session is a typed refusal,
    /// never a call into a freed HPCON.
    #[expect(
        clippy::expect_used,
        reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
    )]
    fn resize(&self, cols: u16, rows: u16) -> bool {
        if !self.is_alive() {
            return false;
        }
        let hpcon = self.hpcon.lock().expect("hpcon mutex poisoned");
        if hpcon.is_null() {
            return false;
        }
        // SAFETY: the HPCON is guarded by the mutex we hold and has not been
        // closed (close() nulls it under the same mutex).
        unsafe { ResizePseudoConsole(*hpcon, coord(cols, rows)) == 0 }
    }

    /// Injects Ctrl+C into the pseudoconsole's foreground input stream.
    ///
    /// The byte is right and always was; what was missing is the process
    /// attribute that decides whether anyone ACTS on the resulting
    /// `CTRL_C_EVENT`. `enable_ctrl_c_for_children` settles that before the
    /// child is created — read its comment before touching this line, because
    /// on its own `write_bytes(&[0x03])` is an acknowledged no-op.
    ///
    /// This stays a Ctrl+C and not a kill: the shell survives, the foreground
    /// command does not. `terminate_foreground` is the escalation for a child
    /// that has decided to ignore its own console.
    fn interrupt(&self) -> bool {
        // Read before the Ctrl+C, which may end the command at once.
        let command = self.running_command();
        let delivered = self.write_bytes(&[0x03]);
        self.set_interrupted(command.filter(|_| delivered));
        delivered
    }

    /// ESCALATION: kills the foreground command tree and keeps the shell.
    ///
    /// Reads membership from the session job rather than walking parent-child
    /// links, for the same reason `close` terminates the job: a grandchild that
    /// has already been re-parented is still in the job and still gets
    /// collected, while a `taskkill /T` sweep would miss it.
    ///
    /// Everything in the job EXCEPT this session's own shell is the foreground
    /// tree. It is killed only while the command that got the Ctrl+C is still
    /// the one running: any other gets its own Ctrl+C and the answer `Some(0)`,
    /// deliberately distinguishable from `None`, which means the job could not
    /// be read or the Ctrl+C could not be sent.
    fn terminate_foreground(&self) -> Option<u32> {
        if !self.is_alive() {
            return None;
        }
        let interrupted = self
            .interrupted
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if !is_same_command(interrupted.as_deref(), self.running_command().as_deref()) {
            return self.interrupt().then_some(0);
        }
        let members = job_process_ids(self.session_job.0)?;
        let mut terminated = 0u32;
        for pid in members {
            // The shell is the session. Killing it here would turn an
            // escalation into a close, and the user would lose the terminal
            // they were trying to get back.
            if pid == self.pid {
                continue;
            }
            // SAFETY: OpenProcess takes a numeric PID; a non-NULL returned
            // handle is owned through TerminateProcess and CloseHandle.
            // PID reuse after enumeration remains an unresolved native risk.
            unsafe {
                let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if handle.is_null() {
                    continue;
                }
                if TerminateProcess(handle, 1) != 0 {
                    terminated += 1;
                }
                CloseHandle(handle);
            }
        }
        Some(terminated)
    }

    /// Ends the session and its whole process tree. Idempotent: a second close
    /// is a no-op, not a double free.
    #[expect(
        clippy::expect_used,
        reason = "a poisoned internal handle or ring mutex indicates a broken lifecycle invariant; refusing continuation avoids using inconsistent native state"
    )]
    fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        // Kernel-terminate the tree FIRST. Unlike a `taskkill /T` sweep this
        // does not walk parent-child links, so a detached grandchild that has
        // already been re-parented is still inside the job and still dies.
        // SAFETY: the job handle is owned by this session and still open.
        unsafe { TerminateJobObject(self.session_job.0, 1) };

        self.close_pseudoconsole();
        {
            let mut handle = self.input_write.lock().expect("input mutex poisoned");
            if *handle != INVALID_HANDLE_VALUE {
                // SAFETY: owned pipe handle, closed exactly once under the mutex.
                unsafe { CloseHandle(*handle) };
                *handle = INVALID_HANDLE_VALUE;
            }
        }
        {
            let _ring = self.shared.ring.lock().expect("ring mutex poisoned");
            self.shared
                .emitter_should_stop
                .store(true, Ordering::SeqCst);
            self.shared.signal.notify_all();
        }

        // SAFETY: these session-owned handles are released once by the closed
        // guard. That guard prevents double close, but pending reader/reaper
        // calls and concurrent job queries remain unresolved native risks.
        unsafe {
            CloseHandle(self.output_read.0);
            CloseHandle(self.process.0);
            CloseHandle(self.session_job.0);
        }
        self.alive.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "Win32 fixture creation and known UTF-16 fixture decoding must succeed before assertions"
)]
#[path = "conpty_tests.rs"]
mod tests;

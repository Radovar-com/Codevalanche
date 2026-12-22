//! codevalanche-process-supervisor
//!
//! The legacy Job Object protocol remains Windows-only. The explicit Unix
//! agent-turn guardian has a separate durable custody protocol: Linux kernel
//! subreaping, not an emulated Job or a process-group emptiness assertion.
//! Unrecognized legacy modes on Unix still refuse without launching a child.

#[cfg(any(windows, test))]
fn supervisor_exit_code(target_exit: u32) -> i32 {
    // Preserve the Windows exit-status bits even when adding the protocol base
    // crosses the signed boundary; a target status must never panic the helper.
    1000i32.wrapping_add(target_exit as i32 & 0x7fff_ffff)
}

#[cfg(any(windows, test))]
fn settled_target_exit_code(
    query_succeeded: bool,
    target_exit: u32,
    process_exited: bool,
) -> Option<u32> {
    if !query_succeeded || !process_exited {
        None
    } else {
        Some(target_exit)
    }
}

#[cfg(any(windows, test))]
fn settle_watcher(
    done: &std::sync::atomic::AtomicBool,
    cancel: bool,
    timeout: std::time::Duration,
    mut cancel_pending: impl FnMut() -> bool,
) -> bool {
    use std::sync::atomic::Ordering;
    let deadline = std::time::Instant::now() + timeout;
    while !done.load(Ordering::SeqCst) {
        // A successful cancellation request or ERROR_NOT_FOUND does not stop
        // the thread from starting its next read. Retry until it publishes done.
        if cancel && !cancel_pending() {
            return false;
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    done.load(Ordering::SeqCst)
}

#[cfg(any(windows, test))]
// Variable-sized Win32 records contain pointers and require pointer alignment.
type Win32BufferWord = usize;


#[cfg(unix)]
mod turn_guardian;

#[cfg(not(windows))]
fn main() {
    #[cfg(unix)]
    {
        let args: Vec<_> = std::env::args_os().collect();
        #[cfg(target_os = "macos")]
        if let Some(result) = turn_guardian::macos_entry(&args) {
            match result {
                Ok(code) => std::process::exit(code),
                Err(error) => {
                    eprintln!("codevalanche-process-supervisor: {error}");
                    std::process::exit(74);
                }
            }
        }
        if args.get(1).is_some_and(|arg| arg == "--agent-turn-observe" || arg == "--agent-turn-owner") {
            let result = if args.get(1).is_some_and(|arg| arg == "--agent-turn-owner") && args.len() == 2 {
                turn_guardian::owner_identity()
            } else if args.len() == 3 {
                turn_guardian::observe(std::path::Path::new(&args[2]))
            } else {
                Err("guardian_arguments_invalid".into())
            };
            match result {
                Ok(value) => { println!("{value}"); return; }
                Err(error) => {
                    eprintln!("codevalanche-process-supervisor: {error}");
                    std::process::exit(74);
                }
            }
        }
        if args.get(1).is_some_and(|arg| arg == "--agent-turn-guardian") {
            let result = if args.len() == 3 {
                turn_guardian::run(std::path::Path::new(&args[2]))
            } else {
                Err("guardian_arguments_invalid".into())
            };
            match result {
                Ok(code) => std::process::exit(code),
                Err(error) => {
                    eprintln!("codevalanche-process-supervisor: {error}");
                    std::process::exit(74);
                }
            }
        }
    }
    eprintln!(
        "codevalanche-process-supervisor: refused - Windows-only. Containment here IS the Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; this target has no equivalent, so no child was supervised and none was contained."
    );
    std::process::exit(2);
}

#[cfg(windows)]
mod windows_only {
//! Codevalanche process supervisor — product authority (protocol v3, `--containment job`).
//!
//! The real Windows lifecycle is graded by
//! `tests/codevalanche-windows-process-supervisor-native-rust-job-parity.test.mts` through the same
//! wire contract used by the packaged Electron sidecar.
//!
//! THE containment property: a supervised child must never outlive its supervisor. It is
//! enforced by one mechanism — the Job Object created with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
//! (see `configure_kill_on_close`). Every process the target spawns is inside that Job, and the
//! kernel destroys the Job — and therefore the whole tree — the instant the supervisor's last
//! handle to it closes, including when the supervisor is killed violently and runs no cleanup.
//!
//! Scope: `--containment job` only. `--containment appcontainer` is a typed refusal, never a
//! best-effort partial sandbox — an unimplemented containment class must fail closed.


use std::ffi::{c_void, OsStr, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use std::os::windows::io::AsRawHandle;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_NOT_FOUND, ERROR_PIPE_CONNECTED, FALSE,
    GENERIC_READ, HANDLE, INVALID_HANDLE_VALUE, TRUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, GetFileInformationByHandle, ReadFile, WriteFile, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_EXISTING, PIPE_ACCESS_DUPLEX, SYNCHRONIZE,
};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PeekNamedPipe,
    PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    GetProcessTimes, GetThreadIOPendingFlag, InitializeProcThreadAttributeList, OpenProcess,
    OpenProcessToken, ResumeThread, UpdateProcThreadAttribute, WaitForMultipleObjects,
    WaitForSingleObject, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
};
use windows_sys::Win32::System::IO::CancelSynchronousIo;

// ---------------------------------------------------------------------------------------------
// Exit vocabulary — identical to the C++ supervisor's, because the same suite grades both.
// ---------------------------------------------------------------------------------------------

const EXIT_USAGE: i32 = 64;
const EXIT_PROTOCOL: i32 = 65;
const EXIT_PARENT: i32 = 66;
const EXIT_CAPABILITY: i32 = 67;
const EXIT_JOB: i32 = 68;
const EXIT_CREATE: i32 = 69;
const EXIT_MEMBERSHIP: i32 = 70;
const EXIT_RESUME: i32 = 71;
const EXIT_PARENT_ENDED: i32 = 72;
const EXIT_CAPABILITY_ENDED: i32 = 73;
const EXIT_WAIT: i32 = 74;
const EXIT_INTERNAL: i32 = 75;

const MAXIMUM_CAPABILITY_HEADER_BYTES: usize = 512;
const MAXIMUM_V3_CONTROL_FRAME_BYTES: usize = 32768;
const MAXIMUM_ENVIRONMENT_BYTES: usize = 1024 * 1024;
const MAXIMUM_RESUME_FRAME_BYTES: usize = 192;

const RESUME_PREFIX_V3: &str = "CODEVALANCHE-SUPERVISOR-RESUME/3 ";
const STOP_FRAME_V3: &str = "CODEVALANCHE-SUPERVISOR-STOP/3\n";
const CAPABILITY_PREFIX_V3: &str = "CODEVALANCHE-SUPERVISOR/3 ";
const ENVIRONMENT_PREFIX_V3: &str = "CODEVALANCHE-SUPERVISOR-ENV/3 ";
const CONTROL_PIPE_PREFIX: &str = r"\\.\pipe\Codevalanche.ProcessSupervisor.";
const PROCESS_START_SCHEMA: &str = "codevalanche.process-start@1";

/// The hash of this file's bytes, bound at compile time by `build.rs`. A receipt can never be
/// pointed at an image built from different source.
const EMBEDDED_SOURCE_SHA256: &str = env!("CODEVALANCHE_SUPERVISOR_SOURCE_SHA256");

/// `PROC_THREAD_ATTRIBUTE_JOB_LIST` — assigns the process to the Job atomically at creation, so
/// there is no window in which a created process exists outside the Job.
const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;
/// `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` — the target inherits EXACTLY these handles and no
/// ambient inheritable handle of the supervisor's.
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;

// ---------------------------------------------------------------------------------------------
// Failure type
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Failure {
    code: i32,
    name: String,
}

impl Failure {
    fn new(code: i32, name: impl Into<String>) -> Self {
        Self {
            code,
            name: name.into(),
        }
    }
}

type Result<T> = std::result::Result<T, Failure>;

fn fail<T>(code: i32, name: &str) -> Result<T> {
    Err(Failure::new(code, name))
}

// ---------------------------------------------------------------------------------------------
// Handle RAII
// ---------------------------------------------------------------------------------------------

struct OwnedHandle(HANDLE);

impl OwnedHandle {
    fn new(value: HANDLE) -> Self {
        Self(value)
    }

    fn valid(&self) -> bool {
        !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE
    }

    fn get(&self) -> HANDLE {
        self.0
    }

    /// Close now. For the Job handle this is the containment event: the kernel kills every
    /// process in the Job the moment the last handle goes away.
    fn reset(&mut self) {
        if self.valid() {
            // SAFETY: OwnedHandle owns this non-null, non-sentinel kernel handle and closes it exactly once.
            unsafe { CloseHandle(self.0) };
        }
        self.0 = std::ptr::null_mut();
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        self.reset();
    }
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

fn hash_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn is_lower_hex_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Length-independent comparison for authorization material.
fn constant_time_equal(left: &str, right: &str) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference: u8 = 0;
    for (a, b) in left.bytes().zip(right.bytes()) {
        difference |= a ^ b;
    }
    difference == 0
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(Some(0)).collect()
}

fn wide_os(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}

fn write_raw(handle: HANDLE, text: &str) -> Result<()> {
    let bytes = text.as_bytes();
    let mut offset = 0usize;
    while offset < bytes.len() {
        let mut written: u32 = 0;
        // SAFETY: The borrowed handle is used synchronously; offset is inside bytes and the requested length is capped to the remaining allocation. written is writable.
        let ok = unsafe {
            WriteFile(
                handle,
                bytes.as_ptr().add(offset),
                u32::try_from(bytes.len() - offset).unwrap_or(u32::MAX),
                &mut written,
                std::ptr::null_mut(),
            )
        };
        if ok == FALSE || written == 0 {
            return fail(EXIT_INTERNAL, "write_failed");
        }
        offset += written as usize;
    }
    Ok(())
}

/// Read one LF-terminated line, one byte at a time, refusing at `maximum` bytes.
///
/// Byte-at-a-time is deliberate and matches the C++: it guarantees the supervisor never consumes
/// a byte beyond the frame it is authorizing, which is what makes the trailing-byte check below
/// meaningful.
fn read_bounded_line(
    input: HANDLE,
    maximum: usize,
    eof_exit: i32,
    eof_name: &str,
    oversized_name: &str,
) -> Result<String> {
    let mut result = Vec::with_capacity(maximum);
    loop {
        if result.len() >= maximum {
            return fail(EXIT_CAPABILITY, oversized_name);
        }
        let mut current: u8 = 0;
        let mut read: u32 = 0;
        // SAFETY: current and read are writable for one byte and one DWORD; the caller keeps the synchronous pipe handle alive.
        let ok = unsafe { ReadFile(input, &mut current, 1, &mut read, std::ptr::null_mut()) };
        if ok == FALSE || read == 0 {
            return fail(eof_exit, eof_name);
        }
        result.push(current);
        if current == b'\n' {
            return String::from_utf8(result)
                .map_err(|_| Failure::new(EXIT_CAPABILITY, oversized_name));
        }
    }
}

fn read_exact(input: HANDLE, bytes: usize, stable_name: &str) -> Result<Vec<u8>> {
    let mut result = vec![0u8; bytes];
    let mut offset = 0usize;
    while offset < bytes {
        let request = u32::try_from(std::cmp::min(bytes - offset, 64 * 1024))
            .map_err(|_| Failure::new(EXIT_INTERNAL, stable_name))?;
        let mut read: u32 = 0;
        // SAFETY: The caller keeps the pipe handle alive; offset and request stay within result, and read is a writable DWORD for synchronous I/O.
        let ok = unsafe {
            ReadFile(
                input,
                result.as_mut_ptr().add(offset),
                request,
                &mut read,
                std::ptr::null_mut(),
            )
        };
        if ok == FALSE || read == 0 {
            return fail(EXIT_CAPABILITY, stable_name);
        }
        offset += read as usize;
    }
    Ok(result)
}

/// Canonical (no-slack) base64 decode. Rejects any encoding that is not the unique canonical
/// form of its bytes, so a nonce cannot be re-encoded into an equivalent-but-different header.
fn decode_canonical_base64(encoded: &str) -> Result<Vec<u8>> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes = encoded.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return fail(EXIT_CAPABILITY, "capability_nonce_invalid");
    }
    let padding = bytes.iter().rev().take_while(|byte| **byte == b'=').count();
    if padding > 2 {
        return fail(EXIT_CAPABILITY, "capability_nonce_invalid");
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let mut accumulator: u32 = 0;
    let mut accumulated_bits = 0u32;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'=' {
            if index < bytes.len() - padding {
                return fail(EXIT_CAPABILITY, "capability_nonce_invalid");
            }
            continue;
        }
        let Some(value) = ALPHABET.iter().position(|candidate| candidate == byte) else {
            return fail(EXIT_CAPABILITY, "capability_nonce_invalid");
        };
        accumulator = (accumulator << 6) | u32::try_from(value).map_err(|_| Failure::new(EXIT_CAPABILITY, "capability_nonce_invalid"))?;
        accumulated_bits += 6;
        if accumulated_bits >= 8 {
            accumulated_bits -= 8;
            out.push(((accumulator >> accumulated_bits) & 0xff) as u8);
        }
    }
    // Canonical form: the discarded tail bits must be zero.
    if accumulated_bits > 0 && (accumulator & ((1 << accumulated_bits) - 1)) != 0 {
        return fail(EXIT_CAPABILITY, "capability_nonce_invalid");
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

struct Options {
    parent_pid: u32,
    control_client_pid: u32,
    control_pipe: String,
    capability_hash: String,
    source_hash: String,
    containment: String,
    target_stdin: String,
    network_policy: String,
    working_directory: OsString,
    target_executable: OsString,
    target_arguments: Vec<OsString>,
    _target_identity_lease: Option<OwnedHandle>,
}

#[derive(Clone, Debug)]
struct TargetIdentity {
    sha256: String,
    volume_serial_number: String,
    file_id: String,
    link_count: u32,
}

fn parse_upper_hex(value: &OsStr, width: usize, stable_name: &str) -> Result<String> {
    let text = narrow_ascii(value, stable_name)?;
    if text.len() != width
        || !text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'A'..=b'F').contains(&byte))
    {
        return fail(EXIT_PROTOCOL, stable_name);
    }
    Ok(text)
}

fn read_open_target_identity(handle: HANDLE) -> Result<TargetIdentity> {
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: The caller retains the open file handle and information is a correctly aligned, fully sized writable Win32 record.
    if unsafe { GetFileInformationByHandle(handle, &mut information) } == FALSE {
        return fail(EXIT_CREATE, "target_identity_unavailable");
    }
    if information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return fail(EXIT_CREATE, "target_identity_type_invalid");
    }
    if information.nNumberOfLinks != 1 {
        return fail(EXIT_CREATE, "target_identity_link_count_mismatch");
    }
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let mut read = 0u32;
        // SAFETY: The caller retains the synchronous file handle; buffer has the requested byte capacity and read is a writable DWORD.
        if unsafe {
            ReadFile(
                handle,
                buffer.as_mut_ptr(),
                u32::try_from(buffer.len()).map_err(|_| Failure::new(EXIT_CREATE, "target_identity_hash_unavailable"))?,
                &mut read,
                std::ptr::null_mut(),
            )
        } == FALSE
        {
            return fail(EXIT_CREATE, "target_identity_hash_unavailable");
        }
        if read == 0 {
            break;
        }
        hasher.update(buffer.get(..read as usize)
            .ok_or_else(|| Failure::new(EXIT_CREATE, "target_identity_hash_unavailable"))?);
    }
    let sha256 = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let file_id = ((information.nFileIndexHigh as u64) << 32) | information.nFileIndexLow as u64;
    Ok(TargetIdentity {
        sha256,
        volume_serial_number: format!("{:08X}", information.dwVolumeSerialNumber),
        file_id: format!("{file_id:016X}"),
        link_count: information.nNumberOfLinks,
    })
}

fn open_target_executable(path: &std::path::Path) -> Result<(OwnedHandle, TargetIdentity)> {
    // SAFETY: The UTF-16 path is NUL-terminated and lives through this call; null security/template pointers request defaults. The result is checked and owned below.
    let handle = OwnedHandle::new(unsafe {
        CreateFileW(
            wide_os(path.as_os_str()).as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    });
    if !handle.valid() {
        return fail(EXIT_CREATE, "target_identity_open_failed");
    }
    let identity = read_open_target_identity(handle.get())?;
    Ok((handle, identity))
}

#[cfg(test)]
fn observe_target_identity(path: &std::path::Path) -> Result<TargetIdentity> {
    let (_, identity) = open_target_executable(path)?;
    Ok(identity)
}

fn pin_target_executable(path: &std::path::Path, expected: &TargetIdentity) -> Result<OwnedHandle> {
    let (handle, observed) = open_target_executable(path)?;
    if !constant_time_equal(&observed.sha256, &expected.sha256) {
        return fail(EXIT_CREATE, "target_identity_hash_mismatch");
    }
    if observed.volume_serial_number != expected.volume_serial_number
        || observed.file_id != expected.file_id
        || observed.link_count != expected.link_count
    {
        return fail(EXIT_CREATE, "target_identity_mismatch");
    }
    Ok(handle)
}

fn parse_parent_pid(value: &OsStr) -> Result<u32> {
    let text = value.to_string_lossy();
    if text.is_empty() || text.len() > 10 || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return fail(EXIT_PROTOCOL, "invalid_parent_pid");
    }
    let parsed: u64 = text
        .parse()
        .map_err(|_| Failure::new(EXIT_PROTOCOL, "invalid_parent_pid"))?;
    if parsed == 0 || parsed > u32::MAX as u64 {
        return fail(EXIT_PROTOCOL, "invalid_parent_pid");
    }
    u32::try_from(parsed).map_err(|_| Failure::new(EXIT_PROTOCOL, "invalid_parent_pid"))
}

fn narrow_ascii(value: &OsStr, stable_name: &str) -> Result<String> {
    let wide_value: Vec<u16> = value.encode_wide().collect();
    let mut result = String::with_capacity(wide_value.len());
    for unit in wide_value {
        if unit > 0x7f {
            return fail(EXIT_PROTOCOL, stable_name);
        }
        result.push(char::from(u8::try_from(unit)
            .map_err(|_| Failure::new(EXIT_PROTOCOL, stable_name))?));
    }
    Ok(result)
}

fn is_valid_control_pipe_name(value: &str) -> bool {
    let Some(suffix) = value.strip_prefix(CONTROL_PIPE_PREFIX) else {
        return false;
    };
    suffix.len() == 32
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Strict positional argument contract. Unknown or reordered arguments are refused BEFORE any
/// target is created — the refusal is the point, not a convenience.
fn parse_options(argv: &[OsString]) -> Result<Options> {
    let argc = argv.len();
    let at = |index: usize| -> &OsStr {
        argv.get(index).map_or(OsStr::new(""), |value| value.as_os_str())
    };
    if argc < 22
        || at(1) != "--protocol"
        || at(2) != "3"
        || at(3) != "--parent-pid"
        || at(5) != "--control-client-pid"
        || at(7) != "--control-pipe"
        || at(9) != "--capability-sha256"
        || at(11) != "--source-sha256"
        || at(13) != "--containment"
        || at(15) != "--target-stdin"
        || at(17) != "--network-policy"
    {
        return fail(EXIT_USAGE, "invalid_arguments");
    }
    let parent_pid = parse_parent_pid(at(4))?;
    let control_client_pid = parse_parent_pid(at(6))?;
    let control_pipe = at(8).to_string_lossy().into_owned();
    if !is_valid_control_pipe_name(&control_pipe) {
        return fail(EXIT_PROTOCOL, "invalid_control_pipe");
    }
    let capability_hash = narrow_ascii(at(10), "invalid_capability_hash")?;
    let source_hash = narrow_ascii(at(12), "invalid_source_hash")?;
    let containment = narrow_ascii(at(14), "invalid_containment")?;
    let target_stdin = narrow_ascii(at(16), "invalid_target_stdin")?;
    let network_policy = narrow_ascii(at(18), "invalid_network_policy")?;
    if !is_lower_hex_sha256(&capability_hash) {
        return fail(EXIT_PROTOCOL, "invalid_capability_hash");
    }
    if !is_lower_hex_sha256(&source_hash) {
        return fail(EXIT_PROTOCOL, "invalid_source_hash");
    }
    if !is_lower_hex_sha256(EMBEDDED_SOURCE_SHA256)
        || !constant_time_equal(&source_hash, EMBEDDED_SOURCE_SHA256)
    {
        return fail(EXIT_PROTOCOL, "source_hash_mismatch");
    }
    if containment != "job" && containment != "appcontainer" {
        return fail(EXIT_PROTOCOL, "invalid_containment");
    }
    if target_stdin != "null" && target_stdin != "pipe" {
        return fail(EXIT_PROTOCOL, "invalid_target_stdin");
    }
    // Fail closed: AppContainer containment is NOT implemented here. Refuse it as a typed
    // protocol error rather than silently degrading to Job-only containment, which would hand
    // back a weaker sandbox than the caller asked for.
    if containment == "appcontainer" {
        return fail(EXIT_PROTOCOL, "appcontainer_containment_unimplemented");
    }
    if network_policy != "inherited" {
        return fail(EXIT_PROTOCOL, "job_network_policy_invalid");
    }
    let mut cursor = 19usize;
    let target_identity = if at(cursor) == "--target-sha256" {
        if cursor + 7 >= argc
            || at(cursor + 2) != "--target-volume-serial"
            || at(cursor + 4) != "--target-file-id"
            || at(cursor + 6) != "--target-link-count"
            || at(cursor + 7) != "1"
        {
            return fail(EXIT_USAGE, "invalid_target_identity_arguments");
        }
        let sha256 = narrow_ascii(at(cursor + 1), "invalid_target_sha256")?;
        if !is_lower_hex_sha256(&sha256) {
            return fail(EXIT_PROTOCOL, "invalid_target_sha256");
        }
        let identity = TargetIdentity {
            sha256,
            volume_serial_number: parse_upper_hex(
                at(cursor + 3),
                8,
                "invalid_target_volume_serial",
            )?,
            file_id: parse_upper_hex(at(cursor + 5), 16, "invalid_target_file_id")?,
            link_count: 1,
        };
        cursor += 8;
        Some(identity)
    } else {
        None
    };
    if cursor + 3 >= argc || at(cursor) != "--cwd" || at(cursor + 2) != "--" {
        return fail(EXIT_USAGE, "invalid_arguments");
    }
    let working_directory = canonical_existing_path(at(cursor + 1), true, "invalid_cwd")?;
    let target_executable = canonical_existing_path(at(cursor + 3), false, "invalid_target")?;
    let target_arguments = argv.get(cursor + 4..).ok_or_else(|| Failure::new(EXIT_USAGE, "invalid_arguments"))?.to_vec();
    let target_identity_lease = match target_identity.as_ref() {
        Some(expected) => Some(pin_target_executable(
            std::path::Path::new(&target_executable),
            expected,
        )?),
        None => None,
    };
    Ok(Options {
        parent_pid,
        control_client_pid,
        control_pipe,
        capability_hash,
        source_hash,
        containment,
        target_stdin,
        network_policy,
        working_directory,
        target_executable,
        target_arguments,
        _target_identity_lease: target_identity_lease,
    })
}

fn canonical_existing_path(value: &OsStr, directory: bool, stable_name: &str) -> Result<OsString> {
    let path = std::path::Path::new(value);
    let Ok(canonical) = path.canonicalize() else {
        return fail(EXIT_PROTOCOL, stable_name);
    };
    let Ok(metadata) = std::fs::metadata(&canonical) else {
        return fail(EXIT_PROTOCOL, stable_name);
    };
    if metadata.is_dir() != directory {
        return fail(EXIT_PROTOCOL, stable_name);
    }
    // Strip the `\\?\` extended-length prefix `canonicalize` adds; CreateProcessW accepts both,
    // but the plain form is what the receipts and the C++ supervisor carry.
    let text = canonical.as_os_str().to_string_lossy().into_owned();
    let stripped = text.strip_prefix(r"\\?\").unwrap_or(&text).to_string();
    Ok(OsString::from(stripped))
}

// ---------------------------------------------------------------------------------------------
// Control pipe
// ---------------------------------------------------------------------------------------------

fn current_user_sid_string() -> Result<String> {
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: GetCurrentProcess returns a valid pseudo handle; token is a writable HANDLE slot and TOKEN_QUERY is sufficient for the subsequent queries.
    let opened = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if opened == FALSE {
        return fail(EXIT_CAPABILITY, "control_pipe_security_failed");
    }
    let token = OwnedHandle::new(token);
    let mut needed: u32 = 0;
    // SAFETY: The token is owned and queryable; a null buffer with zero length is the documented size query and needed is writable.
    unsafe { GetTokenInformation(token.get(), TokenUser, std::ptr::null_mut(), 0, &mut needed) };
    if needed == 0 {
        return fail(EXIT_CAPABILITY, "control_pipe_security_failed");
    }
    let mut buffer = vec![0 as super::Win32BufferWord; (needed as usize).div_ceil(std::mem::size_of::<super::Win32BufferWord>())];
    // SAFETY: The token is owned; buffer has pointer alignment and at least needed writable bytes. needed is a separate writable DWORD.
    let queried = unsafe {
        GetTokenInformation(
            token.get(),
            TokenUser,
            buffer.as_mut_ptr().cast::<c_void>(),
            needed,
            &mut needed,
        )
    };
    if queried == FALSE {
        return fail(EXIT_CAPABILITY, "control_pipe_security_failed");
    }
    // TOKEN_USER begins with SID_AND_ATTRIBUTES { PSID Sid; DWORD Attributes; }
    // SAFETY: A successful TokenUser query initializes TOKEN_USER, whose first field is the SID pointer; pointer-sized storage guarantees its alignment and size.
    let sid = unsafe { *buffer.as_ptr().cast::<*mut c_void>() };
    let mut raw: *mut u16 = std::ptr::null_mut();
    // SAFETY: sid points into the live successful TokenUser result; raw is a writable output slot. The resulting LocalAlloc string is freed after conversion.
    let converted = unsafe { ConvertSidToStringSidW(sid, &mut raw) };
    if converted == FALSE || raw.is_null() {
        return fail(EXIT_CAPABILITY, "control_pipe_security_failed");
    }
    let mut length = 0usize;
    // SAFETY: Successful ConvertSidToStringSidW returned a NUL-terminated UTF-16 allocation; the scan stops at its terminator before the allocation is freed.
    while unsafe { *raw.add(length) } != 0 {
        length += 1;
    }
    // SAFETY: raw is the live UTF-16 allocation returned by ConvertSidToStringSidW, and length was measured up to its NUL terminator.
    let text = OsString::from_wide(unsafe { std::slice::from_raw_parts(raw, length) })
        .to_string_lossy()
        .into_owned();
    // SAFETY: raw is the still-owned LocalAlloc allocation returned by ConvertSidToStringSidW; no references to it survive this free.
    unsafe { LocalFree(raw.cast::<c_void>()) };
    Ok(text)
}

/// Create the single-instance control pipe, granting full access to this user and SYSTEM only.
fn create_control_pipe(options: &Options) -> Result<OwnedHandle> {
    let sddl = format!("D:P(A;;GA;;;{})(A;;GA;;;SY)", current_user_sid_string()?);
    let mut descriptor: *mut c_void = std::ptr::null_mut();
    // SAFETY: The temporary SDDL is NUL-terminated and lives through the call; descriptor is a writable output slot and the optional length output is null.
    let converted = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide(&sddl).as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            std::ptr::null_mut(),
        )
    };
    if converted == FALSE {
        return fail(EXIT_CAPABILITY, "control_pipe_security_failed");
    }
    let security = SECURITY_ATTRIBUTES {
        nLength: u32::try_from(std::mem::size_of::<SECURITY_ATTRIBUTES>())
            .map_err(|_| Failure::new(EXIT_CAPABILITY, "control_pipe_security_failed"))?,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: FALSE,
    };
    // SAFETY: The validated pipe name is NUL-terminated; security and its converted descriptor remain live during this synchronous call. The handle is checked below.
    let pipe = unsafe {
        CreateNamedPipeW(
            wide(&options.control_pipe).as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            64 * 1024,
            64 * 1024,
            5000,
            &security,
        )
    };
    // SAFETY: descriptor is the LocalAlloc allocation returned by successful SDDL conversion; CreateNamedPipeW has finished consuming it.
    unsafe { LocalFree(descriptor) };
    let pipe = OwnedHandle::new(pipe);
    if !pipe.valid() {
        return fail(EXIT_CAPABILITY, "control_pipe_create_failed");
    }
    Ok(pipe)
}

struct SendHandle(HANDLE);
// SAFETY: an opaque Win32 handle may move across threads. Callers either retain its owner until the worker settles or transfer an owned duplicate to the worker.
unsafe impl Send for SendHandle {}

/// Wait for the control client, but never longer than the parent's own lifetime: if the parent
/// dies first the supervisor exits 72 rather than blocking forever holding a live target.
fn connect_control_pipe(
    pipe: &mut OwnedHandle,
    parent: HANDLE,
    expected_client_pid: u32,
) -> Result<()> {
    let connected = Arc::new(AtomicBool::new(false));
    let error = Arc::new(AtomicI32::new(0));
    let worker_pipe = SendHandle(pipe.get());
    let worker_connected = Arc::clone(&connected);
    let worker_error = Arc::clone(&error);
    let handle = std::thread::spawn(move || {
        let pipe = worker_pipe;
        // SAFETY: The worker borrows the synchronous server handle from its owner; a null OVERLAPPED matches the synchronous creation flags.
        let ok = unsafe { ConnectNamedPipe(pipe.0, std::ptr::null_mut()) };
        if ok != FALSE {
            worker_connected.store(true, Ordering::SeqCst);
            return;
        }
        // SAFETY: Reading the current thread error state has no pointer or handle preconditions; it follows the failed Win32 call on this thread.
        let last = unsafe { GetLastError() };
        if last == ERROR_PIPE_CONNECTED {
            worker_connected.store(true, Ordering::SeqCst);
        } else {
            worker_error.store(last as i32, Ordering::SeqCst);
        }
    });

    // Poll the parent while the connect worker runs. Closing the server handle is the only
    // cross-thread operation that deterministically breaks a synchronous ConnectNamedPipe.
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(15_000);
    loop {
        if handle.is_finished() {
            break;
        }
        // SAFETY: The parent process handle is held by the caller with SYNCHRONIZE access for the duration of this nonblocking wait.
        if unsafe { WaitForSingleObject(parent, 0) } != WAIT_TIMEOUT {
            pipe.reset();
            let _ = handle.join();
            return fail(EXIT_PARENT_ENDED, "parent_ended_before_control_connect");
        }
        if std::time::Instant::now() >= deadline {
            pipe.reset();
            let _ = handle.join();
            return fail(EXIT_CAPABILITY, "control_pipe_connect_timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    if handle.join().is_err() {
        return fail(EXIT_INTERNAL, "cleanup_uncertain_control_connect_thread");
    }
    // SAFETY: The parent process handle is held by the caller with SYNCHRONIZE access for the duration of this nonblocking wait.
    if unsafe { WaitForSingleObject(parent, 0) } != WAIT_TIMEOUT {
        return fail(EXIT_PARENT_ENDED, "parent_ended_before_control_connect");
    }
    if !connected.load(Ordering::SeqCst) {
        return Err(Failure::new(
            EXIT_CAPABILITY,
            format!(
                "control_pipe_connect_win32_{}",
                error.load(Ordering::SeqCst)
            ),
        ));
    }
    let mut client_pid: u32 = 0;
    // SAFETY: The connected pipe handle is still owned and client_pid is a writable DWORD output.
    let queried = unsafe { GetNamedPipeClientProcessId(pipe.get(), &mut client_pid) };
    if queried == FALSE || client_pid != expected_client_pid {
        return fail(EXIT_CAPABILITY, "control_pipe_client_mismatch");
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Capability + environment
// ---------------------------------------------------------------------------------------------

fn read_capability(input: HANDLE, expected_hash: &str) -> Result<String> {
    let line = read_bounded_line(
        input,
        MAXIMUM_CAPABILITY_HEADER_BYTES,
        EXIT_CAPABILITY,
        "capability_eof_before_header",
        "capability_header_oversized",
    )?;
    if line.contains('\r') || !line.starts_with(CAPABILITY_PREFIX_V3) {
        return fail(EXIT_CAPABILITY, "capability_header_invalid");
    }
    let encoded = &line[CAPABILITY_PREFIX_V3.len()..line.len() - 1];
    let nonce = decode_canonical_base64(encoded)?;
    if nonce.len() != 32 {
        return fail(EXIT_CAPABILITY, "capability_nonce_invalid");
    }
    let actual = hash_bytes(&nonce);
    if !constant_time_equal(&actual, expected_hash) {
        return fail(EXIT_CAPABILITY, "capability_mismatch");
    }
    Ok(actual)
}

struct Environment {
    block: Vec<u16>,
    names_sha256: String,
    entry_count: usize,
}

fn compare_ascii_environment_names(left: &str, right: &str) -> std::cmp::Ordering {
    let fold = |value: &str| -> String {
        value
            .chars()
            .map(|c| {
                if c.is_ascii_uppercase() {
                    c.to_ascii_lowercase()
                } else {
                    c
                }
            })
            .collect()
    };
    fold(left).cmp(&fold(right))
}

fn read_environment(input: HANDLE) -> Result<Environment> {
    let header = read_bounded_line(
        input,
        256,
        EXIT_CAPABILITY,
        "environment_header_eof",
        "environment_header_oversized",
    )?;
    if header.contains('\r') || !header.starts_with(ENVIRONMENT_PREFIX_V3) {
        return fail(EXIT_CAPABILITY, "environment_header_invalid");
    }
    let payload = &header[ENVIRONMENT_PREFIX_V3.len()..header.len() - 1];
    let parts: Vec<&str> = payload.split(' ').collect();
    let [byte_text, expected_hash] = parts.as_slice() else {
        return fail(EXIT_CAPABILITY, "environment_header_invalid");
    };
    if byte_text.is_empty() || !is_lower_hex_sha256(expected_hash) {
        return fail(EXIT_CAPABILITY, "environment_header_invalid");
    }
    let mut byte_count: usize = 0;
    for byte in byte_text.bytes() {
        if !byte.is_ascii_digit() {
            return fail(EXIT_CAPABILITY, "environment_header_invalid");
        }
        byte_count = byte_count * 10 + (byte - b'0') as usize;
        if byte_count > MAXIMUM_ENVIRONMENT_BYTES {
            return fail(EXIT_CAPABILITY, "environment_oversized");
        }
    }
    if byte_count < 4 || !byte_count.is_multiple_of(2) {
        return fail(EXIT_CAPABILITY, "environment_block_invalid");
    }
    let bytes = read_exact(input, byte_count, "environment_block_eof")?;
    if !constant_time_equal(&hash_bytes(&bytes), expected_hash) {
        return fail(EXIT_CAPABILITY, "environment_hash_mismatch");
    }
    let mut block: Vec<u16> = Vec::with_capacity(byte_count / 2);
    for chunk in bytes.as_chunks::<2>().0 {
        block.push(u16::from_le_bytes(*chunk));
    }
    if !block.ends_with(&[0, 0]) {
        return fail(EXIT_CAPABILITY, "environment_block_invalid");
    }
    if block.as_slice() == [0, 0] {
        return Ok(Environment {
            block,
            names_sha256: hash_bytes(&[]),
            entry_count: 0,
        });
    }
    let mut names: Vec<String> = Vec::new();
    let mut cursor = 0usize;
    while cursor + 1 < block.len() && block.get(cursor).is_some_and(|unit| *unit != 0) {
        let Some(relative_end) = block.get(cursor..).and_then(|tail| tail.iter().position(|unit| *unit == 0)) else {
            return fail(EXIT_CAPABILITY, "environment_block_invalid");
        };
        let end = cursor + relative_end;
        if end >= block.len() - 1 {
            return fail(EXIT_CAPABILITY, "environment_block_invalid");
        }
        let entry = OsString::from_wide(block.get(cursor..end)
            .ok_or_else(|| Failure::new(EXIT_CAPABILITY, "environment_block_invalid"))?)
            .to_string_lossy()
            .into_owned();
        let Some(equals) = entry.find('=') else {
            return fail(EXIT_CAPABILITY, "environment_block_invalid");
        };
        if equals == 0 {
            return fail(EXIT_CAPABILITY, "environment_block_invalid");
        }
        let name = entry[..equals].to_string();
        for character in name.chars() {
            let code = character as u32;
            if !(0x21..=0x7e).contains(&code) || character == '=' {
                return fail(EXIT_CAPABILITY, "environment_name_invalid");
            }
        }
        names.push(name);
        cursor = end + 1;
    }
    if cursor != block.len() - 1 {
        return fail(EXIT_CAPABILITY, "environment_block_invalid");
    }
    for (left, right) in names.iter().zip(names.iter().skip(1)) {
        if compare_ascii_environment_names(left, right)
            != std::cmp::Ordering::Less
        {
            return fail(EXIT_CAPABILITY, "environment_names_not_canonical");
        }
    }
    let joined = names.join("\n");
    Ok(Environment {
        names_sha256: hash_bytes(joined.as_bytes()),
        entry_count: names.len(),
        block,
    })
}

// ---------------------------------------------------------------------------------------------
// Job containment — the load-bearing mechanism
// ---------------------------------------------------------------------------------------------

/// THE containment mechanism.
///
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` makes the kernel terminate every process in the Job when
/// the last Job handle closes. The supervisor holds that handle for its whole life, so:
///   * an orderly stop closes the Job and the tree dies;
///   * a VIOLENT kill of the supervisor (no cleanup code runs at all) still closes the handle as
///     the process object is torn down, and the tree dies anyway.
///
/// Remove this flag and the supervised tree survives its supervisor — which is precisely the
/// orphan-leak the drill in this lane's report demonstrates.
fn configure_kill_on_close(job: HANDLE) -> Result<()> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: The owned job handle remains live and limits is an aligned, fully initialized record whose exact byte size is supplied.
    let ok = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            std::ptr::addr_of!(limits).cast::<c_void>(),
            u32::try_from(std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>())
                .map_err(|_| Failure::new(EXIT_JOB, "job_kill_on_close_failed"))?,
        )
    };
    if ok == FALSE {
        return fail(EXIT_JOB, "job_kill_on_close_failed");
    }
    Ok(())
}

fn is_pid_present_in_job(job: HANDLE, pid: u32) -> bool {
    // One header plus a generous id array; the target tree in these tests is small, and a short
    // buffer is reported as "not present" rather than silently accepted.
    const CAPACITY: usize = 512;
    let mut buffer =
        vec![0 as super::Win32BufferWord; std::mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>().div_ceil(std::mem::size_of::<super::Win32BufferWord>()) + CAPACITY];
    let Ok(buffer_bytes) = u32::try_from(std::mem::size_of_val(buffer.as_slice())) else {
        return false;
    };
    let mut returned: u32 = 0;
    // SAFETY: The owned job handle remains live; the pointer-aligned buffer has the supplied writable byte size and returned is a separate writable DWORD.
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicProcessIdList,
            buffer.as_mut_ptr().cast::<c_void>(),
            buffer_bytes,
            &mut returned,
        )
    };
    if ok == FALSE {
        return false;
    }
    // SAFETY: Successful QueryInformationJobObject initializes the header; pointer-sized storage provides sufficient alignment and space for that header.
    let list = unsafe { &*buffer.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() };
    let count = list.NumberOfProcessIdsInList as usize;
    if count > CAPACITY {
        return false;
    }
    // SAFETY: The successful job query initialized the IDs; count was bounded by CAPACITY and the pointer-aligned backing allocation includes the whole ID array.
    let ids = unsafe {
        std::slice::from_raw_parts(
            std::ptr::addr_of!(list.ProcessIdList).cast::<usize>(),
            count,
        )
    };
    ids.iter().any(|candidate| u32::try_from(*candidate) == Ok(pid))
}

// ---------------------------------------------------------------------------------------------
// Command line quoting
// ---------------------------------------------------------------------------------------------

/// Windows CommandLineToArgvW-compatible quoting, so an argument containing spaces, quotes and
/// backslashes round-trips into the target byte-for-byte.
fn quote_windows_argument(argument: &OsStr) -> Vec<u16> {
    let units: Vec<u16> = argument.encode_wide().collect();
    if units.is_empty() {
        return vec![b'"' as u16, b'"' as u16];
    }
    let needs_quotes = units
        .iter()
        .any(|unit| matches!(*unit, 0x20 | 0x09 | 0x0a | 0x0b | 0x22));
    if !needs_quotes {
        return units;
    }
    let mut output = vec![b'"' as u16];
    let mut backslashes = 0usize;
    for unit in units {
        if unit == b'\\' as u16 {
            backslashes += 1;
            continue;
        }
        if unit == b'"' as u16 {
            for _ in 0..(backslashes * 2 + 1) {
                output.push(b'\\' as u16);
            }
            backslashes = 0;
            output.push(b'"' as u16);
            continue;
        }
        for _ in 0..backslashes {
            output.push(b'\\' as u16);
        }
        backslashes = 0;
        output.push(unit);
    }
    for _ in 0..(backslashes * 2) {
        output.push(b'\\' as u16);
    }
    output.push(b'"' as u16);
    output
}

fn build_command_line(options: &Options) -> Vec<u16> {
    let mut line = quote_windows_argument(&options.target_executable);
    for argument in &options.target_arguments {
        line.push(b' ' as u16);
        line.extend_from_slice(&quote_windows_argument(argument));
    }
    line.push(0);
    line
}

// ---------------------------------------------------------------------------------------------
// PREPARED / CLEANUP frames
// ---------------------------------------------------------------------------------------------

fn file_time_value(low: u32, high: u32) -> u64 {
    ((high as u64) << 32) | low as u64
}

fn process_creation_file_time(process: HANDLE) -> Result<u64> {
    let mut creation = windows_sys::Win32::Foundation::FILETIME::default();
    let mut exit = windows_sys::Win32::Foundation::FILETIME::default();
    let mut kernel = windows_sys::Win32::Foundation::FILETIME::default();
    let mut user = windows_sys::Win32::Foundation::FILETIME::default();
    // SAFETY: The caller keeps a process handle with query access alive; all four distinct FILETIME output records are aligned and writable.
    let ok = unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) };
    if ok == FALSE {
        return fail(EXIT_PARENT, "invalid_parent");
    }
    let creation: windows_sys::Win32::Foundation::FILETIME = creation;
    Ok(file_time_value(
        creation.dwLowDateTime,
        creation.dwHighDateTime,
    ))
}

fn current_executable_hash() -> Result<String> {
    let Ok(path) = std::env::current_exe() else {
        return fail(EXIT_INTERNAL, "helper_path_failed");
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return fail(EXIT_INTERNAL, "helper_path_failed");
    };
    Ok(hash_bytes(&bytes))
}

fn read_os_build() -> u32 {
    // The suite treats this as an opaque environment fact; a stable read via the documented
    // registry-free API surface is unavailable without ntdll, so report the version the OS
    // exposes to processes through `GetVersion`-family data in `KUSER_SHARED_DATA`.
    const KUSER_SHARED_DATA_BUILD: *const u32 = 0x7FFE_0260 as *const u32;
    // SAFETY: Windows maps KUSER_SHARED_DATA read-only for every process; NtBuildNumber is an aligned u32 at this fixed shared mapping offset for the supported Windows ABI.
    unsafe { std::ptr::read_volatile(KUSER_SHARED_DATA_BUILD) }
}

#[allow(clippy::too_many_arguments)]
fn build_prepared_frame(
    options: &Options,
    parent_creation: u64,
    control_client_creation: u64,
    target_pid: u32,
    nonce_hash: &str,
    process_in_job: bool,
    pid_in_job: bool,
    environment: &Environment,
    resume_challenge: &str,
) -> Result<String> {
    let helper_hash = current_executable_hash()?;
    let control_client_binding = format!(
        "codevalanche.control-client@1\npid={}\ncreationFileTime={control_client_creation}",
        options.control_client_pid
    );
    let mut json = String::from("{");
    // Sizes of the Win32 ABI structures this build actually passed to the kernel.
    json.push_str(&format!(
        "\"abiJobBasic\":{}",
        std::mem::size_of::<
            windows_sys::Win32::System::JobObjects::JOBOBJECT_BASIC_LIMIT_INFORMATION,
        >()
    ));
    json.push_str(&format!(
        ",\"abiJobExtended\":{}",
        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()
    ));
    json.push_str(&format!(
        ",\"abiProcessInformation\":{}",
        std::mem::size_of::<PROCESS_INFORMATION>()
    ));
    json.push_str(&format!(
        ",\"abiStartupInfo\":{}",
        std::mem::size_of::<STARTUPINFOW>()
    ));
    json.push_str(&format!(
        ",\"abiStartupInfoEx\":{}",
        std::mem::size_of::<STARTUPINFOEXW>()
    ));
    // Every AppContainer-only fact is structurally present and null, so a job receipt can never
    // be mistaken for an AppContainer qualification receipt.
    for key in [
        "appContainerSidSha256",
        "authRoute",
        "bootstrapPipeDaclSha256",
        "bootstrapPipeDaclProtected",
        "bootstrapPipeDaclAceCount",
        "bootstrapPipeLogonSidSha256",
        "bootstrapPipeProviderSidSha256",
        "bootstrapPipeClientAccessMask",
        "bootstrapPipeFileCreatePipeInstance",
        "bootstrapPipeRejectRemoteClients",
        "bootstrapPipeFirstInstance",
        "bootstrapPipeSingleInstance",
        "bootstrapPipeLowIntegrityNoWriteUp",
        "bootstrapToolDataOpenDenied",
        "bootstrapToolCreateInstanceDenied",
        "bootstrapAuthenticationPolicySha256",
        "bootstrapLauncherExecutableSha256",
        "bootstrapLauncherInvocationSha256",
        "bootstrapLauncherIdentitySha256",
        "bootstrapPipeNameSha256",
    ] {
        json.push_str(&format!(",\"{key}\":null"));
    }
    json.push_str(&format!(",\"containment\":\"{}\"", options.containment));
    json.push_str(&format!(
        ",\"controlClientPid\":{}",
        options.control_client_pid
    ));
    json.push_str(&format!(
        ",\"controlClientCreationFileTime\":\"{control_client_creation}\""
    ));
    json.push_str(&format!(
        ",\"controlClientBindingSha256\":\"{}\"",
        hash_bytes(control_client_binding.as_bytes())
    ));
    json.push_str(&format!(
        ",\"controlPipeNameSha256\":\"{}\"",
        hash_bytes(options.control_pipe.as_bytes())
    ));
    for key in [
        "credentialEpochSha256",
        "daclAppliedSha256",
        "daclBeforeSha256",
    ] {
        json.push_str(&format!(",\"{key}\":null"));
    }
    json.push_str(&format!(
        ",\"environmentEntryCount\":{}",
        environment.entry_count
    ));
    json.push_str(&format!(
        ",\"environmentNamesSha256\":\"{}\"",
        environment.names_sha256
    ));
    json.push_str(",\"filesystemContainment\":\"host\"");
    json.push_str(",\"grantManifestSha256\":null");
    json.push_str(&format!(",\"helperSha256\":\"{helper_hash}\""));
    json.push_str(",\"implementation\":\"native_rust\"");
    json.push_str(",\"internetClientCapabilityPresent\":null");
    json.push_str(",\"loopbackExemption\":false");
    json.push_str(&format!(
        ",\"networkPolicy\":\"{}\"",
        options.network_policy
    ));
    json.push_str(&format!(",\"nonceSha256\":\"{nonce_hash}\""));
    json.push_str(&format!(",\"osBuild\":{}", read_os_build()));
    json.push_str(&format!(
        ",\"parentCreationFileTime\":\"{parent_creation}\""
    ));
    json.push_str(&format!(",\"parentPid\":{}", options.parent_pid));
    json.push_str(",\"phase\":\"prepared\"");
    json.push_str(&format!(",\"pidInJob\":{pid_in_job}"));
    json.push_str(",\"privateNetworkCapabilityPresent\":null");
    json.push_str(",\"processContainment\":\"job_object_kill_on_close\"");
    json.push_str(&format!(",\"processInJob\":{process_in_job}"));
    json.push_str(",\"protocol\":3");
    for key in [
        "providerRuntimeRootIdentitySha256",
        "providerRuntimeRootRequestedPathSha256",
        "providerAuthStatusConfigured",
        "providerAuthStatusExecutableSha256",
        "providerAuthStatusExecutableIdentitySha256",
        "providerAuthStatusClaudeConfigDirRequestedPathSha256",
        "providerAuthStatusInvocationSha256",
        "providerEnvironmentNamesSha256",
        "providerEnvironmentPolicySha256",
        "providerOAuthSecretPresent",
        "providerStateRootIdentitySha256",
        "providerStateRootRequestedPathSha256",
    ] {
        json.push_str(&format!(",\"{key}\":null"));
    }
    json.push_str(&format!(
        ",\"resumeChallengeSha256\":\"{resume_challenge}\""
    ));
    for key in [
        "sandboxRootIdentitySha256",
        "sandboxRootRequestedPathSha256",
        "savedCredentialGrantPresent",
    ] {
        json.push_str(&format!(",\"{key}\":null"));
    }
    json.push_str(&format!(",\"sourceSha256\":\"{}\"", options.source_hash));
    json.push_str(",\"state\":\"prepared\"");
    json.push_str(&format!(",\"targetPid\":{target_pid}"));
    json.push_str(&format!(",\"targetStdin\":\"{}\"", options.target_stdin));
    for key in [
        "tokenAppContainer",
        "toolAppContainerSidSha256",
        "toolExecutableSha256",
        "toolEnvironmentEntryCount",
        "toolEnvironmentNamesSha256",
        "toolEnvironmentPolicySha256",
        "toolInternetClientCapabilityPresent",
        "toolInvocationSha256",
        "toolPidInJob",
        "toolPrivateNetworkCapabilityPresent",
        "toolProcessInJob",
        "toolTargetPid",
        "toolTokenAppContainer",
    ] {
        json.push_str(&format!(",\"{key}\":null"));
    }
    json.push('}');
    let frame = format!("CODEVALANCHE-SUPERVISOR-PREPARED/3 {json}\n");
    if frame.len() > MAXIMUM_V3_CONTROL_FRAME_BYTES {
        return fail(EXIT_INTERNAL, "prepared_frame_oversized");
    }
    Ok(frame)
}

fn build_cleanup_frame(prepared_frame: &str, target_exit: u32) -> String {
    let mut json = String::from("{");
    json.push_str("\"bootstrapAuthenticatedClientCount\":0");
    json.push_str(",\"bootstrapAuthenticationCompleted\":false");
    json.push_str(",\"bootstrapRelayCompleted\":false");
    json.push_str(",\"bootstrapRejectedClientCount\":0");
    json.push_str(",\"bootstrapRejectedClientBytesForwarded\":0");
    json.push_str(",\"bootstrapRejectedClientToolResumeCount\":0");
    json.push_str(",\"bootstrapToolResumeCount\":0");
    json.push_str(",\"providerProfileDeleted\":null");
    json.push_str(",\"daclBeforeAfterEqual\":null");
    json.push_str(",\"daclRestored\":null");
    json.push_str(",\"implementation\":\"native_rust\"");
    json.push_str(",\"jobClosed\":true");
    json.push_str(",\"phase\":\"cleanup\"");
    json.push_str(&format!(
        ",\"preparedFrameSha256\":\"{}\"",
        hash_bytes(prepared_frame.as_bytes())
    ));
    json.push_str(",\"protocol\":3");
    json.push_str(",\"providerLauncherOauthCleared\":null");
    json.push_str(",\"providerStateRootDeleted\":null");
    json.push_str(",\"residualSidAceCount\":null");
    json.push_str(",\"rollbackManifestSha256\":null");
    json.push_str(",\"state\":\"cleaned\"");
    json.push_str(&format!(",\"targetExitCode\":{target_exit}"));
    json.push_str(",\"targetExited\":true");
    json.push_str(",\"terminalFailure\":null");
    json.push_str(",\"toolProfileDeleted\":null");
    json.push('}');
    format!("CODEVALANCHE-SUPERVISOR-CLEANUP/3 {json}\n")
}

// ---------------------------------------------------------------------------------------------
// Resume authorization
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum WatcherOutcome {
    Authorized,
    Failed { code: i32, name: String },
}

/// Validate the single authorization frame. Anything other than exactly one well-formed,
/// receipt-bound RESUME leaves the target suspended and the Job closed — the target never runs.
fn validate_resume_authorization(
    input: HANDLE,
    nonce_hash: &str,
    prepared_frame: &str,
) -> Result<()> {
    let frame = read_bounded_line(
        input,
        MAXIMUM_RESUME_FRAME_BYTES,
        EXIT_CAPABILITY_ENDED,
        "capability_lifetime_ended_before_resume",
        "resume_authorization_oversized",
    )?;
    if frame == STOP_FRAME_V3 {
        return fail(EXIT_CAPABILITY_ENDED, "capability_stop_before_resume");
    }
    if frame.contains('\r') || !frame.starts_with(RESUME_PREFIX_V3) {
        return fail(EXIT_CAPABILITY, "resume_authorization_invalid");
    }
    let payload = &frame[RESUME_PREFIX_V3.len()..frame.len() - 1];
    let parts: Vec<&str> = payload.split(' ').collect();
    let [supplied_nonce, supplied_frame_hash] = parts.as_slice() else {
        return fail(EXIT_CAPABILITY, "resume_authorization_invalid");
    };
    if !is_lower_hex_sha256(supplied_nonce) || !is_lower_hex_sha256(supplied_frame_hash) {
        return fail(EXIT_CAPABILITY, "resume_authorization_invalid");
    }
    let expected_frame_hash = hash_bytes(prepared_frame.as_bytes());
    if !constant_time_equal(supplied_nonce, nonce_hash)
        || !constant_time_equal(supplied_frame_hash, &expected_frame_hash)
    {
        return fail(EXIT_CAPABILITY, "resume_authorization_mismatch");
    }
    // Nothing may follow the authorization. A duplicate or a trailing byte is a different
    // message than the one that was authorized, so it must not run the target.
    let mut available: u32 = 0;
    // SAFETY: The caller retains the synchronous pipe handle; optional buffer outputs are null with zero size and available is a writable DWORD.
    let peeked = unsafe {
        PeekNamedPipe(
            input,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut available,
            std::ptr::null_mut(),
        )
    };
    if peeked == FALSE {
        return fail(
            EXIT_CAPABILITY_ENDED,
            "capability_lifetime_ended_before_resume",
        );
    }
    if available != 0 {
        return fail(
            EXIT_CAPABILITY,
            "resume_authorization_duplicate_or_trailing",
        );
    }
    Ok(())
}

fn duplicate_watcher_handle(source: HANDLE) -> Result<HANDLE> {
    use windows_sys::Win32::Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS};
    let mut duplicate: HANDLE = std::ptr::null_mut();
    // SAFETY: GetCurrentProcess supplies valid pseudo handles; the source is retained by the caller, duplicate is writable, and each successful duplicate receives a separate owner.
    let ok = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            source,
            GetCurrentProcess(),
            &mut duplicate,
            0,
            FALSE,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == FALSE {
        return fail(EXIT_CAPABILITY, "capability_watcher_duplicate_failed");
    }
    Ok(duplicate)
}

struct Watcher {
    worker: Option<std::thread::JoinHandle<()>>,
    thread: HANDLE,
    outcome: Arc<Mutex<WatcherOutcome>>,
    done: Arc<AtomicBool>,
}

impl Watcher {
    /// Start a watcher on its OWN duplicate of the control handle.
    ///
    /// The duplicate is load-bearing, not hygiene: a blocking `ReadFile` pending on a
    /// synchronous handle serializes against a `WriteFile` issued on that same handle, so a
    /// watcher parked on the caller's handle would deadlock the cleanup frame the supervisor
    /// must still emit. This is the same reason the C++ supervisor duplicates in
    /// `StartCapabilityWatcher`.
    fn start(
        control: HANDLE,
        authorization_mode: bool,
        nonce_hash: String,
        prepared_frame: String,
    ) -> Result<Self> {
        let duplicate = duplicate_watcher_handle(control)?;
        let outcome = Arc::new(Mutex::new(WatcherOutcome::Failed {
            code: EXIT_CAPABILITY_ENDED,
            name: "capability_lifetime_ended".to_string(),
        }));
        let done = Arc::new(AtomicBool::new(false));
        let worker_outcome = Arc::clone(&outcome);
        let worker_done = Arc::clone(&done);
        let input = SendHandle(duplicate);
        let worker = std::thread::spawn(move || {
            let input = input;
            let result = if authorization_mode {
                validate_resume_authorization(input.0, &nonce_hash, &prepared_frame)
                    .map(|()| WatcherOutcome::Authorized)
            } else {
                read_bounded_line(
                    input.0,
                    MAXIMUM_RESUME_FRAME_BYTES,
                    EXIT_CAPABILITY_ENDED,
                    "capability_lifetime_ended",
                    "capability_control_oversized",
                )
                .map(|frame| {
                    if frame == STOP_FRAME_V3 {
                        WatcherOutcome::Failed {
                            code: EXIT_CAPABILITY_ENDED,
                            name: "capability_stop".to_string(),
                        }
                    } else {
                        WatcherOutcome::Failed {
                            code: EXIT_CAPABILITY,
                            name: "capability_control_invalid".to_string(),
                        }
                    }
                })
            };
            let value = match result {
                Ok(value) => value,
                Err(failure) => WatcherOutcome::Failed {
                    code: failure.code,
                    name: failure.name,
                },
            };
            if let Ok(mut slot) = worker_outcome.lock() {
                *slot = value;
                worker_done.store(true, Ordering::SeqCst);
            } else {
                worker_done.store(true, Ordering::SeqCst);
            }
            // SAFETY: The watcher owns this successful DuplicateHandle result; its final read has returned and no other owner closes it.
            unsafe { CloseHandle(input.0) };
        });
        let thread = worker.as_raw_handle() as HANDLE;
        let mut watcher = Self {
            worker: Some(worker),
            thread,
            outcome,
            done,
        };
        if !authorization_mode {
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(5000);
            loop {
                if watcher.finished() {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    let _ = watcher.dispose(true);
                    return fail(EXIT_INTERNAL, "cleanup_uncertain_lifetime_watcher");
                }
                let mut io_pending = FALSE;
                // SAFETY: The join handle keeps the watcher thread handle alive and io_pending is a writable BOOL output.
                let inspected = unsafe { GetThreadIOPendingFlag(watcher.thread, &mut io_pending) };
                if inspected == FALSE {
                    let _ = watcher.dispose(true);
                    return fail(EXIT_INTERNAL, "cleanup_uncertain_lifetime_watcher");
                }
                if io_pending != FALSE {
                    break;
                }
                std::thread::yield_now();
            }
        }
        Ok(watcher)
    }

    /// Retire the watcher, optionally cancelling a blocking read that will never return.
    ///
    /// `cancel` is required before the supervisor writes anything else to the control pipe: a
    /// pending synchronous `ReadFile` serializes against a `WriteFile` on the same pipe, so the
    /// cleanup frame would never be delivered. Bounded on purpose — an unjoinable watcher is
    /// reported as uncertain cleanup, never waited on forever.
    fn dispose(&mut self, cancel: bool) -> bool {
        let Some(worker) = self.worker.take() else {
            return true;
        };
        if !super::settle_watcher(
            &self.done,
            cancel,
            std::time::Duration::from_millis(5000),
            || {
                // SAFETY: The retained JoinHandle keeps this thread handle valid while its pending synchronous operation is cancelled.
                let cancelled = unsafe { CancelSynchronousIo(self.thread) };
                if cancelled != FALSE {
                    return true;
                }
                // SAFETY: Reading the current thread error state has no pointer or handle preconditions; it follows the failed Win32 call on this thread.
                (unsafe { GetLastError() }) == ERROR_NOT_FOUND
            },
        ) {
            self.worker = Some(worker);
            return false;
        }
        worker.join().is_ok()
    }

    fn finished(&self) -> bool {
        self.done.load(Ordering::SeqCst)
    }

    /// Read the settled outcome without blocking. The outcome is published before `done` is
    /// set, so reading it after `finished()` is race-free.
    fn outcome_if_finished(&self) -> Option<WatcherOutcome> {
        if !self.finished() {
            return None;
        }
        Some(
            self.outcome
                .lock()
                .map(|slot| slot.clone())
                .unwrap_or(WatcherOutcome::Failed {
                    code: EXIT_INTERNAL,
                    name: "capability_watcher_poisoned".to_string(),
                }),
        )
    }

    /// Linearize lifetime completion against the one transition out of CREATE_SUSPENDED.
    /// The worker publishes `done` while holding this same mutex, so either completion wins
    /// and the target stays suspended until the Job closes, or resume wins before completion.
    fn resume_target_unless_finished(&self, target_thread: HANDLE) -> Result<bool> {
        let _handoff = self
            .outcome
            .lock()
            .map_err(|_| Failure::new(EXIT_INTERNAL, "capability_watcher_poisoned"))?;
        if self.finished() {
            return Ok(false);
        }
        // SAFETY: The caller retains the primary thread handle from successful suspended CreateProcessW, with resume rights, throughout the handoff.
        if unsafe { ResumeThread(target_thread) } == u32::MAX {
            return fail(EXIT_RESUME, "target_resume_failed");
        }
        Ok(true)
    }
}

// ---------------------------------------------------------------------------------------------
// Target creation
// ---------------------------------------------------------------------------------------------

struct AttributeList {
    buffer: Vec<super::Win32BufferWord>,
}

impl AttributeList {
    fn new(count: u32) -> Result<Self> {
        let mut bytes: usize = 0;
        // SAFETY: A null attribute-list pointer and writable bytes implement the documented size query; count and flags are scalar inputs.
        unsafe {
            InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut bytes);
        }
        if bytes == 0 {
            return fail(EXIT_CREATE, "attribute_list_size_failed");
        }
        let mut buffer = vec![0 as super::Win32BufferWord; bytes.div_ceil(std::mem::size_of::<super::Win32BufferWord>())];
        // SAFETY: The pointer-aligned backing allocation has at least bytes writable bytes; bytes is a separate writable size and initialization must succeed before ownership is established.
        let ok = unsafe {
            InitializeProcThreadAttributeList(
                buffer.as_mut_ptr().cast::<LPPROC_THREAD_ATTRIBUTE_LIST>()
                    as LPPROC_THREAD_ATTRIBUTE_LIST,
                count,
                0,
                &mut bytes,
            )
        };
        if ok == FALSE {
            return fail(EXIT_CREATE, "attribute_list_init_failed");
        }
        Ok(Self { buffer })
    }

    fn get(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buffer.as_mut_ptr().cast()
    }

    fn update(&mut self, attribute: usize, value: *const c_void, size: usize) -> Result<()> {
        // SAFETY: The list was initialized successfully; private callers pass live HANDLE arrays of exactly size bytes, declared before the list so they outlive its destruction.
        let ok = unsafe {
            UpdateProcThreadAttribute(
                self.get(),
                0,
                attribute,
                value,
                size,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok == FALSE {
            return fail(EXIT_JOB, "job_list_attribute_failed");
        }
        Ok(())
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        // SAFETY: Only successfully initialized lists construct AttributeList; its aligned backing storage remains live and is deleted once before the vector drops.
        unsafe { DeleteProcThreadAttributeList(self.buffer.as_mut_ptr().cast()) };
    }
}

fn duplicate_approved_handle(source: HANDLE, stable_name: &str) -> Result<OwnedHandle> {
    use windows_sys::Win32::Foundation::DuplicateHandle;
    use windows_sys::Win32::Foundation::DUPLICATE_SAME_ACCESS;
    if source.is_null() || source == INVALID_HANDLE_VALUE {
        return fail(EXIT_CREATE, stable_name);
    }
    let mut duplicate: HANDLE = std::ptr::null_mut();
    // SAFETY: GetCurrentProcess supplies valid pseudo handles; the source is retained by the caller, duplicate is writable, and each successful duplicate receives a separate owner.
    let ok = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            source,
            GetCurrentProcess(),
            &mut duplicate,
            0,
            TRUE,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == FALSE {
        return fail(EXIT_CREATE, stable_name);
    }
    Ok(OwnedHandle::new(duplicate))
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

fn run(argv: &[OsString]) -> Result<i32> {
    // Read-only identity query used by the sidecar's generation fences. This
    // mode neither launches a target nor acquires a process-control right.
    if argv.get(1).is_some_and(|value| value == "--process-start-ticks") {
        if argv.len() != 3 { return fail(EXIT_USAGE, "invalid_identity_probe_arguments"); }
        let pid = parse_parent_pid(argv.get(2)
            .ok_or_else(|| Failure::new(EXIT_USAGE, "invalid_identity_probe_arguments"))?)?;
        // SAFETY: OpenProcess takes scalar access/ID inputs; the result is validated before any query and then owned by OwnedHandle.
        let process = OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) });
        if !process.valid() { return fail(EXIT_PARENT, "process_identity_unavailable"); }
        // FILETIME begins in 1601; the legacy .NET UTC ticks begin in 0001.
        // Preserve that exact representation so existing leases remain valid.
        let ticks = process_creation_file_time(process.get())?
            .checked_add(504_911_232_000_000_000)
            .ok_or_else(|| Failure::new(EXIT_PARENT, "process_identity_overflow"))?;
        let frame = format!("{{\"schema\":\"{PROCESS_START_SCHEMA}\",\"pid\":{pid},\"creationTicks\":\"{ticks}\"}}\n");
        // SAFETY: GetStdHandle takes a predefined scalar selector; write_raw handles an invalid or unwritable borrowed result as an I/O error.
        write_raw(unsafe { GetStdHandle(STD_OUTPUT_HANDLE) }, &frame)?;
        return Ok(0);
    }
    let options = parse_options(argv)?;

    // SAFETY: OpenProcess takes scalar access/ID inputs; the returned handle is validated and owned below before any query or wait.
    let parent = OwnedHandle::new(unsafe {
        OpenProcess(
            SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
            FALSE,
            options.parent_pid,
        )
    });
    if !parent.valid() {
        return fail(EXIT_PARENT, "invalid_parent");
    }
    let parent_creation = process_creation_file_time(parent.get())?;

    // SAFETY: OpenProcess takes scalar access/ID inputs; the returned handle is validated and owned below before any query or wait.
    let control_client = OwnedHandle::new(unsafe {
        OpenProcess(
            SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
            FALSE,
            options.control_client_pid,
        )
    });
    if !control_client.valid() {
        return fail(EXIT_PARENT, "invalid_control_client");
    }
    let control_client_creation = process_creation_file_time(control_client.get())?;

    let mut control = create_control_pipe(&options)?;
    // SAFETY: GetStdHandle takes a predefined scalar selector; write_raw handles an invalid or unwritable borrowed result as an I/O error.
    let stderr_handle = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
    write_raw(
        stderr_handle,
        &format!(
            "CODEVALANCHE-SUPERVISOR-CONTROL-READY/3 {}\n",
            hash_bytes(options.control_pipe.as_bytes())
        ),
    )?;
    connect_control_pipe(&mut control, parent.get(), options.control_client_pid)?;

    let nonce_hash = read_capability(control.get(), &options.capability_hash)?;
    let environment = read_environment(control.get())?;

    // SAFETY: The parent process handle is held by the caller with SYNCHRONIZE access for the duration of this nonblocking wait.
    if unsafe { WaitForSingleObject(parent.get(), 0) } != WAIT_TIMEOUT {
        return fail(EXIT_PARENT, "parent_ended_before_create");
    }

    // ---- Containment established BEFORE any target exists -------------------------------
    // SAFETY: Null security/name pointers select an unnamed, non-inheritable job; the returned kernel handle is checked and given one owner.
    let mut job = OwnedHandle::new(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) });
    if !job.valid() {
        return fail(EXIT_JOB, "job_create_failed");
    }
    configure_kill_on_close(job.get())?;

    // ---- stdio -------------------------------------------------------------------------
    let approved_input = if options.target_stdin == "null" {
        // SAFETY: The NUL device name is NUL-terminated; null security/template pointers select defaults. The returned handle is validated and owned before use.
        let null_input = OwnedHandle::new(unsafe {
            CreateFileW(
                wide("NUL").as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        });
        if !null_input.valid() {
            return fail(EXIT_CREATE, "null_input_open_failed");
        }
        duplicate_approved_handle(null_input.get(), "target_input_duplicate_failed")?
    } else {
        return fail(EXIT_PROTOCOL, "job_target_stdin_pipe_unimplemented");
    };
    let approved_output = duplicate_approved_handle(
        // SAFETY: GetStdHandle takes a predefined scalar selector; consumers validate the borrowed result or handle the subsequent I/O failure.
        unsafe { GetStdHandle(STD_OUTPUT_HANDLE) },
        "target_output_duplicate_failed",
    )?;
    let approved_error = duplicate_approved_handle(stderr_handle, "target_error_duplicate_failed")?;

    // ---- create the target SUSPENDED, inside the Job, with an exact handle list ---------
    let job_list = [job.get()];
    let handle_list = [
        approved_input.get(),
        approved_output.get(),
        approved_error.get(),
    ];
    let mut attributes = AttributeList::new(2)?;
    attributes.update(
        PROC_THREAD_ATTRIBUTE_JOB_LIST,
        job_list.as_ptr().cast::<c_void>(),
        std::mem::size_of_val(&job_list),
    )?;
    attributes.update(
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        handle_list.as_ptr().cast::<c_void>(),
        std::mem::size_of_val(&handle_list),
    )?;

    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = u32::try_from(std::mem::size_of::<STARTUPINFOEXW>())
        .map_err(|_| Failure::new(EXIT_CREATE, "target_create_size_failed"))?;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = approved_input.get();
    startup.StartupInfo.hStdOutput = approved_output.get();
    startup.StartupInfo.hStdError = approved_error.get();
    startup.lpAttributeList = attributes.get();

    let mut command_line = build_command_line(&options);
    let mut information = PROCESS_INFORMATION::default();
    // SAFETY: All UTF-16 names are NUL-terminated and live for the call; command_line is writable, environment is validated double-NUL UTF-16, startup and attribute HANDLE arrays remain live, and information is writable.
    let created = unsafe {
        CreateProcessW(
            wide_os(&options.target_executable).as_ptr(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            TRUE,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            environment.block.as_ptr().cast::<c_void>(),
            wide_os(&options.working_directory).as_ptr(),
            std::ptr::addr_of!(startup.StartupInfo).cast(),
            &mut information,
        )
    };
    if created == FALSE {
        // SAFETY: Reading the current thread error state has no pointer or handle preconditions; it follows the failed Win32 call on this thread.
        let last = unsafe { GetLastError() };
        return Err(Failure::new(
            EXIT_CREATE,
            format!("target_create_win32_{last}"),
        ));
    }
    let target_process = OwnedHandle::new(information.hProcess);
    let target_thread = OwnedHandle::new(information.hThread);
    let target_pid = information.dwProcessId;

    // Membership is verified, never assumed: an unverified assignment is exactly the class of
    // bug that leaks a live tree.
    let mut in_job: i32 = FALSE;
    // SAFETY: Both process and job handles remain owned and in_job is a writable BOOL output.
    let queried = unsafe { IsProcessInJob(target_process.get(), job.get(), &mut in_job) };
    if queried == FALSE || in_job == FALSE {
        return fail(EXIT_MEMBERSHIP, "membership_process_check_failed");
    }
    let pid_in_job = is_pid_present_in_job(job.get(), target_pid);
    if !pid_in_job {
        return fail(EXIT_MEMBERSHIP, "membership_pid_list_failed");
    }

    let resume_challenge = hash_bytes(&target_pid.to_le_bytes());
    let prepared_frame = build_prepared_frame(
        &options,
        parent_creation,
        control_client_creation,
        target_pid,
        &nonce_hash,
        in_job != FALSE,
        pid_in_job,
        &environment,
        &resume_challenge,
    )?;
    write_raw(control.get(), &prepared_frame)?;

    // ---- authorization -----------------------------------------------------------------
    let mut watcher = Watcher::start(
        control.get(),
        true,
        nonce_hash.clone(),
        prepared_frame.clone(),
    )?;
    let authorization = loop {
        if let Some(outcome) = watcher.outcome_if_finished() {
            break outcome;
        }
        // SAFETY: The parent process handle is held by the caller with SYNCHRONIZE access for the duration of this nonblocking wait.
        if unsafe { WaitForSingleObject(parent.get(), 0) } != WAIT_TIMEOUT {
            // Parent lifetime is authority: dropping the Job kills the still-suspended target.
            job.reset();
            let _ = wait_for_exit(target_process.get(), 5000);
            if !watcher.dispose(true) {
                return fail(EXIT_INTERNAL, "cleanup_uncertain_capability_watcher");
            }
            return fail(EXIT_PARENT_ENDED, "parent_lifetime_ended");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
    if !watcher.dispose(false) {
        return fail(
            EXIT_INTERNAL,
            "cleanup_uncertain_resume_authorization_watcher",
        );
    }
    if let WatcherOutcome::Failed { code, name } = authorization {
        // Refused authorization. Close the Job FIRST so the still-suspended target is destroyed
        // before this process reports anything at all — the refusal must not leave a live pid.
        job.reset();
        let _ = wait_for_exit(target_process.get(), 5000);
        if name == "capability_stop_before_resume" {
            // An explicit pre-resume STOP is a clean, requested shutdown, not a failure: emit
            // the cleanup receipt and exit 0.
            let exit = target_exit_code(target_process.get()).unwrap_or(0);
            let cleanup = build_cleanup_frame(&prepared_frame, exit);
            if write_raw(control.get(), &cleanup).is_err() {
                return fail(EXIT_INTERNAL, "cleanup_uncertain_control_write_failed");
            }
            return Ok(0);
        }
        return Err(Failure::new(code, name));
    }

    // ---- run ----------------------------------------------------------------------------
    let mut lifetime_watcher = Watcher::start(control.get(), false, String::new(), String::new())?;
    let parent_alive_before_resume =
        // SAFETY: The parent process handle is held by the caller with SYNCHRONIZE access for the duration of this nonblocking wait.
        unsafe { WaitForSingleObject(parent.get(), 0) } == WAIT_TIMEOUT;
    let target_resumed = if parent_alive_before_resume {
        match lifetime_watcher.resume_target_unless_finished(target_thread.get()) {
            Ok(resumed) => resumed,
            Err(failure) => {
                job.reset();
                let _ = wait_for_exit(target_process.get(), 5000);
                if !lifetime_watcher.dispose(true) {
                    return fail(EXIT_INTERNAL, "cleanup_uncertain_lifetime_watcher");
                }
                return Err(failure);
            }
        }
    } else {
        false
    };

    if target_resumed {
        let waits = [target_process.get(), parent.get()];
        loop {
            // SAFETY: Both handles in the live two-element array have SYNCHRONIZE access and their owners remain alive throughout the bounded wait.
            let signalled = unsafe { WaitForMultipleObjects(2, waits.as_ptr(), FALSE, 25) };
            if signalled == WAIT_OBJECT_0 {
                // Target exited on its own.
                break;
            }
            if signalled == WAIT_OBJECT_0 + 1 {
                // Parent death AFTER authorization. The parent still wins lifetime authority —
                // the tree dies with it — but this is an authorized run reaching its end, not a
                // protocol failure, so it reports the target's exit like any other stop.
                break;
            }
            if lifetime_watcher.finished() {
                // Capability EOF or an explicit STOP after resume. Both mean the same thing: the
                // control client no longer authorizes this tree, so close the Job and reap.
                break;
            }
        }
    }
    job.reset();
    let _ = wait_for_exit(target_process.get(), 5000);
    // Retire the watcher BEFORE the cleanup write, or its pending read blocks the write.
    if !lifetime_watcher.dispose(true) {
        return fail(EXIT_INTERNAL, "cleanup_uncertain_lifetime_watcher");
    }
    let target_exit = target_exit_code(target_process.get())?;
    let cleanup_frame = build_cleanup_frame(&prepared_frame, target_exit);
    if write_raw(control.get(), &cleanup_frame).is_err() {
        // The Job is already closed and the tree is already dead, but the cleanup receipt could
        // not be delivered — report the uncertainty rather than a clean exit.
        return fail(EXIT_INTERNAL, "cleanup_uncertain_control_write_failed");
    }
    Ok(super::supervisor_exit_code(target_exit))
}

fn wait_for_exit(process: HANDLE, timeout_ms: u32) -> bool {
    // SAFETY: The caller retains the process handle with SYNCHRONIZE access throughout this bounded wait.
    unsafe { WaitForSingleObject(process, timeout_ms) == WAIT_OBJECT_0 }
}

fn target_exit_code(process: HANDLE) -> Result<u32> {
    // STILL_ACTIVE (259) is also a legal process exit code. Only a signalled
    // process handle proves that the returned DWORD is a final exit status.
    let process_exited = wait_for_exit(process, 0);
    let mut exit: u32 = 0;
    // SAFETY: The caller retains the process handle with query access and exit is a writable DWORD output.
    let ok = unsafe { GetExitCodeProcess(process, &mut exit) };
    super::settled_target_exit_code(ok != FALSE, exit, process_exited)
        .ok_or_else(|| Failure::new(EXIT_WAIT, "target_exit_unavailable"))
}

pub fn windows_main() {
    let argv: Vec<OsString> = std::env::args_os().collect();
    match run(&argv) {
        Ok(code) => std::process::exit(code),
        Err(failure) => {
            // SAFETY: GetStdHandle takes a predefined scalar selector; write_raw handles an invalid or unwritable borrowed result as an I/O error.
            let stderr_handle = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
            let _ = write_raw(
                stderr_handle,
                &format!("CODEVALANCHE-SUPERVISOR-ERROR/2 {}\n", failure.name),
            );
            std::process::exit(failure.code);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[expect(clippy::expect_used, reason = "The native fixture must join its real pipe reader even if cancellation settlement fails")]
    fn a_native_read_started_after_a_missed_cancel_is_retired() {
        use std::sync::Barrier;
        use std::time::Duration;
        use windows_sys::Win32::System::Pipes::CreatePipe;

        let (mut input, mut output) = (std::ptr::null_mut(), std::ptr::null_mut());
        // SAFETY: Both handle output slots are writable; null security requests
        // non-inheritable anonymous pipe ends, each owned below after success.
        assert_ne!(unsafe { CreatePipe(&mut input, &mut output, std::ptr::null(), 0) }, FALSE);
        let input_owner = OwnedHandle::new(input);
        let mut output_owner = OwnedHandle::new(output);
        let input = SendHandle(input_owner.get());
        let before_read = Arc::new(Barrier::new(2));
        let worker_before_read = Arc::clone(&before_read);
        let done = Arc::new(AtomicBool::new(false));
        let worker_done = Arc::clone(&done);
        let worker = std::thread::spawn(move || {
            let input = input;
            // First rendezvous: this thread has finished starting. Second: it may read.
            worker_before_read.wait();
            worker_before_read.wait();
            let (mut byte, mut read) = (0u8, 0u32);
            // SAFETY: The test retains input_owner until this worker joins;
            // byte and read are writable buffers for the synchronous read.
            let _ = unsafe { ReadFile(input.0, &mut byte, 1, &mut read, std::ptr::null_mut()) };
            worker_done.store(true, Ordering::SeqCst);
        });
        let thread = worker.as_raw_handle() as HANDLE;
        let mut first_result = None;
        // A thread that is still starting can have synchronous I/O of its own to
        // cancel, so the first cancellation is judged only after it has started.
        before_read.wait();
        let settled = super::super::settle_watcher(&done, true, Duration::from_secs(5), || {
            // SAFETY: The worker JoinHandle retains this live thread handle.
            let cancelled = unsafe { CancelSynchronousIo(thread) };
            let error = if cancelled == FALSE {
                // SAFETY: The thread-local error is read immediately after the
                // failed cancellation request on this thread.
                unsafe { GetLastError() }
            } else {
                0
            };
            if first_result.is_none() {
                first_result = Some((cancelled, error));
                // The first cancellation sees a worker held before ReadFile.
                // Release that gap only after the real Win32 result is known.
                before_read.wait();
            }
            cancelled != FALSE || error == ERROR_NOT_FOUND
        });
        // Closing the writer guarantees EOF and joins the fixture even on RED.
        output_owner.reset();
        worker.join().expect("native reader joins");
        assert_eq!(first_result, Some((FALSE, ERROR_NOT_FOUND)));
        assert!(settled, "a read started after ERROR_NOT_FOUND was left pending");
    }

    #[test]
    #[expect(clippy::expect_used, reason = "The native child fixture must start and exit successfully before its real handle is inspected")]
    fn a_real_child_exit_code_259_is_a_final_status() {
        use codevalanche_process_supervisor::windows_process::{spawn_hidden, windows_command_prompt};
        let mut command = windows_command_prompt().expect("resolve the system command prompt");
        command.args(["/d", "/c", "exit 259"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let mut child = spawn_hidden(&mut command).expect("spawn child with exit code 259");
        assert_eq!(child.wait().expect("wait for child").code(), Some(259));
        assert_eq!(
            target_exit_code(child.as_raw_handle() as HANDLE)
                .expect("final status from the signalled child handle"),
            259
        );
    }

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            hash_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hash_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    #[expect(clippy::unwrap_used, reason = "Known-valid fixture setup and conversions must fail this test if their assumptions change")]
    fn canonical_base64_rejects_non_canonical_tails() {
        // 32 zero bytes encode canonically; a tail with non-zero slack bits must be refused.
        let canonical = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        assert_eq!(decode_canonical_base64(canonical).unwrap().len(), 32);
        assert!(decode_canonical_base64("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB=").is_err());
        assert!(decode_canonical_base64("A").is_err());
        assert!(decode_canonical_base64("!!!!").is_err());
    }

    #[test]
    fn control_pipe_name_shape_is_pinned() {
        assert!(is_valid_control_pipe_name(
            r"\\.\pipe\Codevalanche.ProcessSupervisor.0123456789abcdef0123456789abcdef"
        ));
        // Wrong length, wrong alphabet, and wrong prefix are all refused.
        assert!(!is_valid_control_pipe_name(
            r"\\.\pipe\Codevalanche.ProcessSupervisor.0123456789abcdef0123456789abcde"
        ));
        assert!(!is_valid_control_pipe_name(
            r"\\.\pipe\Codevalanche.ProcessSupervisor.0123456789ABCDEF0123456789abcdef"
        ));
        assert!(!is_valid_control_pipe_name(
            r"\\.\pipe\Other.0123456789abcdef"
        ));
    }

    #[test]
    #[expect(clippy::unwrap_used, reason = "Known-valid fixture setup and conversions must fail this test if their assumptions change")]
    fn quoting_round_trips_hostile_arguments() {
        let render = |value: &str| -> String {
            String::from_utf16(&quote_windows_argument(OsStr::new(value))).unwrap()
        };
        assert_eq!(render(""), "\"\"");
        assert_eq!(render("plain"), "plain");
        assert_eq!(render("with space"), "\"with space\"");
        assert_eq!(render("quote\"inside"), "\"quote\\\"inside\"");
        assert_eq!(render("trailing\\"), "trailing\\");
        assert_eq!(render("trailing space\\"), "\"trailing space\\\\\"");
    }

    #[test]
    fn constant_time_equal_is_value_correct() {
        assert!(constant_time_equal("abc", "abc"));
        assert!(!constant_time_equal("abc", "abd"));
        assert!(!constant_time_equal("abc", "ab"));
    }

    #[test]
    #[expect(clippy::unwrap_used, reason = "Known-valid fixture setup and conversions must fail this test if their assumptions change")]
    fn target_identity_pin_rejects_hash_mismatch_on_the_open_file() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-supervisor-target-pin-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("target.exe");
        std::fs::write(&target, b"codevalanche-target").unwrap();
        let observed = observe_target_identity(&target).unwrap();
        let wrong = TargetIdentity {
            sha256: "0".repeat(64),
            ..observed
        };
        let failure = match pin_target_executable(&target, &wrong) {
            Ok(_) => panic!("mismatched target hash was admitted"),
            Err(failure) => failure,
        };
        assert_eq!(failure.name, "target_identity_hash_mismatch");
        std::fs::remove_dir_all(root).unwrap();
    }
}
}

#[cfg(windows)]
fn main() {
    windows_only::windows_main()
}

#[cfg(test)]
mod exit_code_tests {
    #[test]
    fn a_signalled_process_may_have_exit_code_259() {
        assert_eq!(super::settled_target_exit_code(true, 259, true), Some(259));
    }

    #[test]
    fn queried_exit_status_preserves_bits_and_query_failure() {
        assert_eq!(super::settled_target_exit_code(true, 0, true), Some(0));
        assert_eq!(
            super::settled_target_exit_code(true, u32::MAX, true),
            Some(u32::MAX)
        );
        assert_eq!(super::settled_target_exit_code(false, 0, true), None);
        assert_eq!(super::settled_target_exit_code(false, 259, true), None);
        assert_eq!(super::settled_target_exit_code(true, 259, false), None);
        assert_eq!(super::settled_target_exit_code(true, 0, false), None);
    }

    #[test]
    fn win32_variable_buffers_guarantee_pointer_alignment() {
        assert!(std::mem::align_of::<super::Win32BufferWord>() >= std::mem::align_of::<usize>());
    }

    #[test]
    fn target_exit_status_cannot_overflow_the_supervisor() {
        assert_eq!(super::supervisor_exit_code(0), 1000);
        assert_eq!(super::supervisor_exit_code(0x7fff_ffff), i32::MIN + 999);
        assert_eq!(super::supervisor_exit_code(u32::MAX), i32::MIN + 999);
    }
}

#[cfg(test)]
mod watcher_settlement_tests {
    use std::sync::atomic::AtomicBool;
    #[cfg(unix)]
    use std::sync::atomic::Ordering;
    #[cfg(unix)]
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn a_completed_watcher_needs_no_cancellation() {
        let done = AtomicBool::new(true);
        assert!(super::settle_watcher(&done, true, Duration::ZERO, || {
            panic!("a completed worker must not be cancelled")
        }));
    }

    #[cfg(unix)]
    #[test]
    #[expect(clippy::expect_used, reason = "The fixture must own a real socket pair and join its reader thread")]
    fn a_pending_reader_is_cancelled_and_joined() {
        use std::io::Read;
        use std::net::Shutdown;
        use std::os::unix::net::UnixStream;

        let (mut reader, _writer) = UnixStream::pair().expect("socket pair");
        let cancellation = reader.try_clone().expect("cancellation endpoint");
        let done = Arc::new(AtomicBool::new(false));
        let worker_done = Arc::clone(&done);
        let worker = std::thread::spawn(move || {
            let _ = reader.read(&mut [0]);
            worker_done.store(true, Ordering::SeqCst);
        });
        let settled = super::settle_watcher(&done, true, Duration::from_secs(1), || {
            cancellation.shutdown(Shutdown::Read).is_ok()
        });
        let _ = cancellation.shutdown(Shutdown::Read);
        worker.join().expect("reader joins");
        assert!(settled);
    }

    #[cfg(unix)]
    #[test]
    #[expect(clippy::expect_used, reason = "The fixture must own a real socket pair and join its reader thread even when the regression fails")]
    fn a_cancel_missed_between_reads_is_retried() {
        use std::io::Read;
        use std::net::Shutdown;
        use std::os::unix::net::UnixStream;
        use std::sync::Barrier;

        let (mut reader, _writer) = UnixStream::pair().expect("socket pair");
        let cancellation = reader.try_clone().expect("cancellation endpoint");
        let before_read = Arc::new(Barrier::new(2));
        let worker_before_read = Arc::clone(&before_read);
        let done = Arc::new(AtomicBool::new(false));
        let worker_done = Arc::clone(&done);
        let worker = std::thread::spawn(move || {
            worker_before_read.wait();
            let _ = reader.read(&mut [0]);
            worker_done.store(true, Ordering::SeqCst);
        });
        let mut attempts = 0;
        let settled = super::settle_watcher(&done, true, Duration::from_millis(100), || {
            attempts += 1;
            if attempts == 1 {
                // The reader has no pending I/O at this cancellation attempt,
                // just as CancelSynchronousIo may return ERROR_NOT_FOUND.
                before_read.wait();
                true
            } else {
                cancellation.shutdown(Shutdown::Read).is_ok()
            }
        });
        // Always wake and join the real reader, including on the RED run.
        let _ = cancellation.shutdown(Shutdown::Read);
        worker.join().expect("reader joins");
        assert!(settled, "a read started after a missed cancellation was left blocked");
        assert!(attempts >= 2, "cancellation must be retried until settlement");
    }
}

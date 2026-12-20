//! A launchd job gives the provider an immutable resource coalition. Unlike a
//! process group, membership survives fork/exec/setsid and IDs are not reused.
//! The controller stays outside that coalition and never certifies a PID scan
//! as emptiness: only the kernel's started/exited counters (or reaping) do that.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};

#[cfg(target_os = "macos")]
use std::sync::atomic::AtomicBool;

const CHILD_MODE: &str = "--agent-turn-guardian-macos-child";
const LABEL_PREFIX: &str = "com.codevalanche.agent-turn.";
const PAYLOAD_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProviderLaunch {
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    env: Vec<(Vec<u8>, Vec<u8>)>,
}

#[derive(Default)]
struct FrameDecoder {
    bytes: Vec<u8>,
}
impl FrameDecoder {
    fn push(&mut self, chunk: &[u8]) -> Result<(), String> {
        if self.bytes.len().saturating_add(chunk.len()) > 2 * PAYLOAD_LIMIT + 8 {
            return Err("guardian_channel_frame_invalid".into());
        }
        self.bytes.extend_from_slice(chunk);
        Ok(())
    }
    fn next(&mut self) -> Result<Option<Value>, String> {
        if self.bytes.len() < 4 {
            return Ok(None);
        }
        let size = u32::from_be_bytes(
            self.bytes[..4]
                .try_into()
                .map_err(|_| "guardian_channel_frame_invalid")?,
        ) as usize;
        if size > PAYLOAD_LIMIT {
            return Err("guardian_channel_frame_invalid".into());
        }
        if self.bytes.len() < size + 4 {
            return Ok(None);
        }
        let value = serde_json::from_slice(&self.bytes[4..size + 4])
            .map_err(|_| "guardian_channel_frame_invalid")?;
        self.bytes.drain(..size + 4);
        Ok(Some(value))
    }
    fn partial(&self) -> bool {
        !self.bytes.is_empty()
    }
}

fn xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn service_label(identity: &str) -> Result<String, String> {
    if !super::uuid(identity) {
        return Err("guardian_process_identity_invalid".into());
    }
    Ok(format!("{LABEL_PREFIX}{identity}"))
}

fn service_pid(output: &str) -> Result<u32, String> {
    let mut values = output
        .lines()
        .filter_map(|line| line.trim().strip_prefix("pid = "));
    let pid = values
        .next()
        .and_then(|value| value.trim().parse::<u32>().ok())
        .filter(|pid| *pid > 0)
        .ok_or("guardian_launchd_process_unavailable")?;
    if values.next().is_some() {
        return Err("guardian_launchd_process_ambiguous".into());
    }
    Ok(pid)
}

fn task_token_matches(token: &[u32; 8], pid: u32, version: u32) -> bool {
    token[5] == pid && token[7] == version
}

fn signal_version(before: (u64, i32), after: (u64, i32)) -> Option<u32> {
    (before == after).then_some(before.1 as u32)
}

fn empty_count(started: u64, exited: u64) -> Result<bool, String> {
    if exited > started {
        return Err("guardian_coalition_counters_invalid".into());
    }
    Ok(started == exited)
}

fn checked_metadata(
    attempt: &Value,
    identity: &str,
    uid: u32,
) -> Result<(u64, String, String), String> {
    let id = attempt["coalitionId"]
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or("guardian_coalition_identity_missing")?;
    let boot = attempt["bootSession"]
        .as_str()
        .filter(|boot| super::uuid(boot))
        .ok_or("guardian_boot_identity_missing")?;
    let label = service_label(identity)?;
    if attempt["serviceLabel"] != label
        || attempt["serviceDomain"] != format!("gui/{uid}")
        || attempt["platform"] != "macos-coalition"
    {
        return Err("guardian_coalition_scope_mismatch".into());
    }
    Ok((id, boot.into(), format!("gui/{uid}/{label}")))
}

fn plist(executable: &Path, socket: &Path, nonce: &str, label: &str) -> Result<String, String> {
    let executable = executable.to_str().ok_or("guardian_executable_invalid")?;
    let socket = socket.to_str().ok_or("guardian_socket_invalid")?;
    // No provider argv or environment is stored in a launchd plist. The private
    // memory channel supplies them only after the coalition is persisted.
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{}</string>
<key>ProgramArguments</key><array><string>{}</string><string>{CHILD_MODE}</string><string>{}</string><string>{}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><false/>
<key>LaunchOnlyOnce</key><true/><key>AbandonProcessGroup</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>StandardInPath</key><string>/dev/null</string>
<key>StandardOutPath</key><string>/dev/null</string>
<key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>"#,
        xml(label),
        xml(executable),
        xml(socket),
        xml(nonce)
    ))
}

pub(super) fn entry(args: &[OsString]) -> Option<Result<i32, String>> {
    if args.get(1).is_none_or(|arg| arg != CHILD_MODE) {
        return None;
    }
    if args.len() != 4 {
        return Some(Err("guardian_arguments_invalid".into()));
    }
    let socket = Path::new(&args[2]);
    let Some(nonce) = args[3].to_str().filter(|nonce| super::uuid(nonce)) else {
        return Some(Err("guardian_nonce_invalid".into()));
    };
    #[cfg(target_os = "macos")]
    return Some(os::child(socket, nonce));
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (socket, nonce);
        Some(Err("guardian_platform_unsupported".into()))
    }
}

#[cfg(target_os = "macos")]
pub(super) fn owner_birth(pid: u32) -> Result<Option<String>, String> {
    os::owner_birth(pid)
}

#[cfg(target_os = "macos")]
pub(super) fn run_owned(launch: &super::Launch, ended: &AtomicBool) -> Result<i32, String> {
    os::run_owned(launch, ended)
}

#[cfg(target_os = "macos")]
pub(super) fn reconcile(
    launch: &super::Launch,
    record: &mut Value,
    owner_dead: bool,
) -> Result<(), String> {
    os::reconcile(launch, record, owner_dead)
}

#[cfg(target_os = "macos")]
mod os {
    use super::*;
    use std::{
        ffi::{c_void, CString},
        fs,
        io::{Read, Write},
        mem::{size_of, zeroed},
        os::{
            fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
            unix::{
                ffi::{OsStrExt, OsStringExt},
                fs::PermissionsExt,
                net::{UnixListener, UnixStream},
            },
        },
        process::{Command, Stdio},
        sync::atomic::Ordering,
        time::{Duration, Instant},
    };

    #[repr(C)]
    #[derive(Default)]
    struct CoalitionUsage {
        started: u64,
        exited: u64,
    }
    #[repr(C)]
    #[derive(Default)]
    struct CoalitionIds {
        ids: [u64; 2],
        reserved: [u64; 3],
    }
    #[repr(C)]
    #[derive(Default)]
    struct UniqueInfo {
        uuid: [u8; 16],
        unique: u64,
        parent_unique: u64,
        version: i32,
        parent_version: i32,
        reserved: [u64; 2],
    }
    type SignalByToken = unsafe extern "C" fn(*mut [u32; 8], i32) -> i32;
    type UsageFn = unsafe extern "C" fn(u64, *mut CoalitionUsage, usize) -> i32;

    fn symbol(name: &'static [u8]) -> Result<*mut c_void, String> {
        // SAFETY: the static name is NUL-terminated; RTLD_DEFAULT performs only
        // symbol lookup in the current process's system libraries.
        let value = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr().cast()) };
        if value.is_null() {
            Err("guardian_coalition_api_unavailable".into())
        } else {
            Ok(value)
        }
    }
    fn signal_api() -> Result<SignalByToken, String> {
        // SAFETY: Apple's libproc exports this exact C signature. A missing
        // symbol on older macOS is a refusal, never a PID-only kill fallback.
        Ok(unsafe {
            std::mem::transmute::<*mut c_void, SignalByToken>(symbol(
                b"proc_signal_with_audittoken\0",
            )?)
        })
    }
    unsafe extern "C" {
        static mach_task_self_: u32;
        fn task_for_pid(owner: u32, pid: i32, port: *mut u32) -> i32;
        fn task_info(port: u32, flavor: u32, info: *mut i32, count: *mut u32) -> i32;
        fn task_terminate(port: u32) -> i32;
        fn mach_port_deallocate(owner: u32, port: u32) -> i32;
    }
    struct TaskPort(u32);
    impl Drop for TaskPort {
        fn drop(&mut self) {
            // SAFETY: exactly one send right is owned after task_for_pid succeeds.
            unsafe {
                mach_port_deallocate(mach_task_self_, self.0);
            }
        }
    }
    fn stop_task_by_identity(pid: i32, version: u32) -> Result<bool, String> {
        let mut raw = 0u32;
        // SAFETY: the initialized output receives a send right to one exact
        // task. Obtaining a right does not signal or mutate that task.
        if unsafe { task_for_pid(mach_task_self_, pid, &mut raw) } != 0 || raw == 0 {
            return if unique(pid)?.is_none() {
                Ok(false)
            } else {
                Err("guardian_task_control_denied".into())
            };
        }
        let port = TaskPort(raw);
        let mut token = [0u32; 8];
        let mut count = 8u32;
        // SAFETY: TASK_AUDIT_TOKEN=15 has exactly eight natural_t fields. Query
        // the task right, rather than the PID, so a reused PID cannot substitute
        // a different task between verification and task_terminate.
        if unsafe { task_info(port.0, 15, token.as_mut_ptr().cast(), &mut count) } != 0
            || count != 8
        {
            return Ok(false);
        }
        if !task_token_matches(&token, pid as u32, version) {
            return Ok(false);
        }
        // SAFETY: this is the same exact task whose audit identity just matched.
        // The kernel right remains bound to that task even after PID reuse.
        if unsafe { task_terminate(port.0) } != 0 {
            return Err("guardian_child_stop_failed".into());
        }
        Ok(true)
    }

    fn usage(id: u64) -> Result<Option<CoalitionUsage>, String> {
        // SAFETY: the looked-up libSystem function has this signature; the
        // stable first 16 bytes are tasks_started/tasks_exited in XNU.
        let function = unsafe {
            std::mem::transmute::<*mut c_void, UsageFn>(symbol(b"coalition_info_resource_usage\0")?)
        };
        let mut value = CoalitionUsage::default();
        if unsafe { function(id, &mut value, size_of::<CoalitionUsage>()) } == 0 {
            empty_count(value.started, value.exited)?;
            return Ok(Some(value));
        }
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            Ok(None)
        } else {
            Err("guardian_coalition_query_failed".into())
        }
    }
    fn is_empty(id: u64) -> Result<bool, String> {
        match usage(id)? {
            None => Ok(true),
            Some(value) => empty_count(value.started, value.exited),
        }
    }
    fn coalition(pid: u32) -> Result<Option<u64>, String> {
        let mut ids = CoalitionIds::default();
        // SAFETY: proc_pidinfo writes at most the supplied initialized struct;
        // flavor20 is PROC_PIDCOALITIONINFO and its ABI is five u64 fields.
        let read = unsafe {
            libc::proc_pidinfo(
                pid as i32,
                20,
                0,
                (&mut ids as *mut CoalitionIds).cast(),
                size_of::<CoalitionIds>() as i32,
            )
        };
        if read == size_of::<CoalitionIds>() as i32 && ids.ids[0] > 0 {
            return Ok(Some(ids.ids[0]));
        }
        if read == 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return Ok(None);
        }
        Err("guardian_coalition_identity_unavailable".into())
    }
    fn unique(pid: i32) -> Result<Option<UniqueInfo>, String> {
        let mut info = UniqueInfo::default();
        // SAFETY: flavor17 is PROC_PIDUNIQIDENTIFIERINFO with a 56-byte ABI.
        let read = unsafe {
            libc::proc_pidinfo(
                pid,
                17,
                0,
                (&mut info as *mut UniqueInfo).cast(),
                size_of::<UniqueInfo>() as i32,
            )
        };
        if read == size_of::<UniqueInfo>() as i32 {
            return Ok(Some(info));
        }
        if read == 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return Ok(None);
        }
        Err("guardian_process_identity_unavailable".into())
    }
    fn boot_session() -> Result<String, String> {
        let key = CString::new("kern.bootsessionuuid").expect("static sysctl name");
        let mut bytes = [0u8; 128];
        let mut length = bytes.len();
        // SAFETY: initialized buffer and writable size out-parameter; no sysctl
        // value is written because both new-value arguments are null/zero.
        if unsafe {
            libc::sysctlbyname(
                key.as_ptr(),
                bytes.as_mut_ptr().cast(),
                &mut length,
                std::ptr::null_mut(),
                0,
            )
        } != 0
            || length > bytes.len()
        {
            return Err("guardian_boot_identity_unavailable".into());
        }
        let value = std::str::from_utf8(&bytes[..length])
            .map_err(|_| "guardian_boot_identity_unavailable")?
            .trim_end_matches('\0');
        if !super::super::uuid(value) {
            return Err("guardian_boot_identity_unavailable".into());
        }
        Ok(value.to_ascii_lowercase())
    }
    pub(super) fn owner_birth(pid: u32) -> Result<Option<String>, String> {
        process_birth(pid, false)
    }
    fn process_birth(pid: u32, include_zombie: bool) -> Result<Option<String>, String> {
        // SAFETY: libc's proc_bsdinfo matches Apple's current public ABI.
        let mut info: libc::proc_bsdinfo = unsafe { zeroed() };
        let read = unsafe {
            libc::proc_pidinfo(
                pid as i32,
                3,
                u64::from(include_zombie),
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                size_of::<libc::proc_bsdinfo>() as i32,
            )
        };
        if read == 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return Ok(None);
        }
        if read != size_of::<libc::proc_bsdinfo>() as i32 || info.pbi_pid != pid {
            return Err("guardian_owner_identity_unavailable".into());
        }
        Ok(Some(format!(
            "darwin:{}:{}:{}",
            boot_session()?,
            info.pbi_start_tvsec,
            info.pbi_start_tvusec
        )))
    }

    fn command(args: &[&str]) -> Result<std::process::Output, String> {
        let mut child = Command::new("/bin/launchctl")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| "guardian_launchd_unavailable")?;
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if child
                .try_wait()
                .map_err(|_| "guardian_launchd_response_unknown")?
                .is_some()
            {
                return child
                    .wait_with_output()
                    .map_err(|_| "guardian_launchd_response_unknown".into());
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err("guardian_launchd_response_unknown".into());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    fn stop_service(target: &str) -> Result<(), String> {
        let answer = command(&["bootout", target])?;
        if answer.status.success() {
            return Ok(());
        }
        let check = command(&["print", target])?;
        let diagnostic = String::from_utf8_lossy(&check.stderr);
        if !check.status.success() && diagnostic.contains("Could not find service") {
            Ok(())
        } else {
            Err("guardian_launchd_stop_unconfirmed".into())
        }
    }
    fn peer_pid(stream: &UnixStream) -> Result<u32, String> {
        let mut pid: libc::pid_t = 0;
        let mut size = size_of::<libc::pid_t>() as libc::socklen_t;
        // SAFETY: LOCAL_PEERPID returns the connecting process's immutable
        // kernel-derived peer identity, not the JSON sender's claimed PID.
        if unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                0,
                2,
                (&mut pid as *mut libc::pid_t).cast(),
                &mut size,
            )
        } != 0
            || pid <= 0
        {
            return Err("guardian_channel_peer_unverified".into());
        }
        Ok(pid as u32)
    }
    fn all_pids() -> Result<Vec<i32>, String> {
        // SAFETY: null/zero requests the current required count from libproc.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count < 0 || count > 262_144 {
            return Err("guardian_child_census_failed".into());
        }
        let mut values = vec![0i32; (count as usize + 256).min(262_144)];
        // SAFETY: the vector owns initialized writable storage of the given size.
        let read = unsafe {
            libc::proc_listallpids(
                values.as_mut_ptr().cast(),
                (values.len() * size_of::<i32>()) as i32,
            )
        };
        if read < 0 || read as usize > values.len() {
            return Err("guardian_child_census_failed".into());
        }
        values.truncate(read as usize);
        Ok(values)
    }
    fn kill_members(id: u64, exclude: Option<u32>) -> Result<(), String> {
        // The audit-token signal API was added after the app's minimum macOS.
        // Older systems use an identity-checked Mach task control right. Both
        // routes leave OS authorization checks intact and never kill by PID.
        let signal = signal_api().ok();
        for pid in all_pids()? {
            if pid <= 0 || exclude == Some(pid as u32) {
                continue;
            }
            let Some(before) = unique(pid)? else {
                continue;
            };
            if coalition(pid as u32)? != Some(id) {
                continue;
            }
            let Some(after) = unique(pid)? else {
                continue;
            };
            let Some(version) = signal_version(
                (before.unique, before.version),
                (after.unique, after.version),
            ) else {
                continue;
            };
            let mut token = [0u32; 8];
            token[5] = pid as u32;
            token[7] = version;
            // SAFETY: libproc validates the PID version atomically under a
            // process reference before signalling, so reuse cannot kill a new
            // unrelated process. Same-user/MAC signal checks remain in effect.
            if let Some(signal) = signal {
                let error = unsafe { signal(&mut token, libc::SIGKILL) };
                if error != 0 && error != libc::ESRCH {
                    return Err("guardian_child_stop_failed".into());
                }
            } else {
                stop_task_by_identity(pid, version)?;
            }
        }
        Ok(())
    }
    fn drain(id: u64, exclude: Option<u32>) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let count = usage(id)?;
            if count
                .as_ref()
                .is_none_or(|value| value.started - value.exited == u64::from(exclude.is_some()))
            {
                return Ok(());
            }
            kill_members(id, exclude)?;
            if Instant::now() >= deadline {
                return Err("guardian_child_stop_unconfirmed".into());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn send_fds(stream: &UnixStream, descriptors: [RawFd; 3]) -> Result<(), String> {
        let mut byte = [0u8];
        let mut io = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut control = vec![
            0usize;
            (unsafe { libc::CMSG_SPACE(size_of_val(&descriptors) as u32) }
                as usize)
                .div_ceil(size_of::<usize>())
        ];
        let mut message: libc::msghdr = unsafe { zeroed() };
        message.msg_iov = &mut io;
        message.msg_iovlen = 1;
        message.msg_control = control.as_mut_ptr().cast();
        message.msg_controllen = (control.len() * size_of::<usize>()) as _;
        // SAFETY: CMSG macros operate only within the allocated aligned buffer;
        // SCM_RIGHTS duplicates these exact three already-owned descriptors.
        unsafe {
            let header = libc::CMSG_FIRSTHDR(&message);
            if header.is_null() {
                return Err("guardian_channel_rights_invalid".into());
            }
            (*header).cmsg_level = libc::SOL_SOCKET;
            (*header).cmsg_type = libc::SCM_RIGHTS;
            (*header).cmsg_len = libc::CMSG_LEN(size_of_val(&descriptors) as u32) as _;
            std::ptr::copy_nonoverlapping(
                descriptors.as_ptr().cast::<u8>(),
                libc::CMSG_DATA(header),
                size_of_val(&descriptors),
            );
            if libc::sendmsg(stream.as_raw_fd(), &message, 0) != 1 {
                return Err("guardian_channel_rights_failed".into());
            }
        }
        Ok(())
    }
    fn receive_fds(stream: &UnixStream) -> Result<[OwnedFd; 3], String> {
        let mut byte = [0u8];
        let mut io = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut control = [0usize; 8];
        let mut message: libc::msghdr = unsafe { zeroed() };
        message.msg_iov = &mut io;
        message.msg_iovlen = 1;
        message.msg_control = control.as_mut_ptr().cast();
        message.msg_controllen = size_of_val(&control) as _;
        // SAFETY: recvmsg owns the SCM_RIGHTS handles returned into aligned
        // initialized storage; each accepted descriptor is adopted exactly once.
        unsafe {
            if libc::recvmsg(stream.as_raw_fd(), &mut message, 0) != 1
                || message.msg_flags & libc::MSG_CTRUNC != 0
            {
                return Err("guardian_channel_rights_failed".into());
            }
            let header = libc::CMSG_FIRSTHDR(&message);
            if header.is_null()
                || (*header).cmsg_level != libc::SOL_SOCKET
                || (*header).cmsg_type != libc::SCM_RIGHTS
                || (*header).cmsg_len as usize
                    != libc::CMSG_LEN((3 * size_of::<RawFd>()) as u32) as usize
            {
                return Err("guardian_channel_rights_invalid".into());
            }
            let mut values = [-1i32; 3];
            std::ptr::copy_nonoverlapping(
                libc::CMSG_DATA(header),
                values.as_mut_ptr().cast::<u8>(),
                size_of_val(&values),
            );
            if values.iter().any(|fd| *fd < 0) {
                return Err("guardian_channel_rights_invalid".into());
            }
            Ok(values.map(|fd| OwnedFd::from_raw_fd(fd)))
        }
    }
    fn write_frame(stream: &mut UnixStream, frame: &impl Serialize) -> Result<(), String> {
        let data = serde_json::to_vec(frame).map_err(|_| "guardian_channel_frame_invalid")?;
        if data.len() > PAYLOAD_LIMIT {
            return Err("guardian_channel_frame_invalid".into());
        }
        let mut framed = (data.len() as u32).to_be_bytes().to_vec();
        framed.extend(data);
        stream
            .write_all(&framed)
            .map_err(|_| "guardian_channel_write_failed".into())
    }
    fn read_frame(stream: &mut UnixStream) -> Result<Value, String> {
        let mut size = [0u8; 4];
        stream
            .read_exact(&mut size)
            .map_err(|_| "guardian_channel_read_failed")?;
        let size = u32::from_be_bytes(size) as usize;
        if size > PAYLOAD_LIMIT {
            return Err("guardian_channel_frame_invalid".into());
        }
        let mut bytes = vec![0u8; size];
        stream
            .read_exact(&mut bytes)
            .map_err(|_| "guardian_channel_read_failed")?;
        serde_json::from_slice(&bytes).map_err(|_| "guardian_channel_frame_invalid".into())
    }

    enum FramePoll {
        Pending,
        Closed,
        Frame(Value),
    }
    fn poll_frame(stream: &mut UnixStream, frames: &mut FrameDecoder) -> Result<FramePoll, String> {
        if let Some(value) = frames.next()? {
            return Ok(FramePoll::Frame(value));
        }
        let mut chunk = [0u8; 8192];
        match stream.read(&mut chunk) {
            Ok(0) if frames.partial() => Err("guardian_channel_frame_truncated".into()),
            Ok(0) => Ok(FramePoll::Closed),
            Ok(count) => {
                frames.push(&chunk[..count])?;
                Ok(match frames.next()? {
                    Some(value) => FramePoll::Frame(value),
                    None => FramePoll::Pending,
                })
            }
            Err(error)
                if [
                    std::io::ErrorKind::WouldBlock,
                    std::io::ErrorKind::TimedOut,
                    std::io::ErrorKind::Interrupted,
                ]
                .contains(&error.kind()) =>
            {
                Ok(FramePoll::Pending)
            }
            Err(_) => Err("guardian_channel_read_failed".into()),
        }
    }

    pub(super) fn child(socket: &Path, nonce: &str) -> Result<i32, String> {
        if !socket.is_absolute() {
            return Err("guardian_socket_invalid".into());
        }
        let mut stream = UnixStream::connect(socket).map_err(|_| "guardian_channel_unavailable")?;
        stream
            .set_read_timeout(Some(Duration::from_secs(15)))
            .map_err(|_| "guardian_channel_unavailable")?;
        write_frame(
            &mut stream,
            &json!({"nonce":nonce,"pid":std::process::id()}),
        )?;
        let fds = receive_fds(&stream)?;
        let launch: ProviderLaunch = serde_json::from_value(read_frame(&mut stream)?)
            .map_err(|_| "guardian_channel_frame_invalid")?;
        if !launch.executable.is_absolute() || !launch.cwd.is_absolute() {
            return Err("guardian_target_invalid".into());
        }
        let [input, output, error] = fds;
        let mut command = Command::new(&launch.executable);
        command
            .args(&launch.args)
            .current_dir(&launch.cwd)
            .env_clear()
            .envs(launch.env.iter().map(|(key, value)| {
                (
                    OsString::from_vec(key.clone()),
                    OsString::from_vec(value.clone()),
                )
            }))
            .stdin(Stdio::from(input))
            .stdout(Stdio::from(output))
            .stderr(Stdio::from(error));
        let mut child = command
            .spawn()
            .map_err(|_| "guardian_target_spawn_failed")?;
        drop(command);
        let birth =
            process_birth(child.id(), true)?.ok_or("guardian_target_identity_unavailable")?;
        write_frame(
            &mut stream,
            &json!({"spawned":true,"pid":child.id(),"birth":birth}),
        )?;
        let id = coalition(std::process::id())?.ok_or("guardian_coalition_identity_unavailable")?;
        stream
            .set_read_timeout(Some(Duration::from_millis(20)))
            .map_err(|_| "guardian_channel_unavailable")?;
        let mut exit = None;
        let mut frames = FrameDecoder::default();
        loop {
            if exit.is_none() {
                if let Some(status) = child.try_wait().map_err(|_| "guardian_child_wait_failed")? {
                    use std::os::unix::process::ExitStatusExt;
                    let code = status
                        .code()
                        .unwrap_or_else(|| 128 + status.signal().unwrap_or(9));
                    write_frame(&mut stream, &json!({"exitCode":code}))?;
                    exit = Some(code);
                }
            }
            match poll_frame(&mut stream, &mut frames) {
                Ok(FramePoll::Closed) => {
                    drain(id, Some(std::process::id()))?;
                    return Ok(137);
                }
                Ok(FramePoll::Frame(request)) => {
                    if request == json!({"release":true})
                        && exit.is_some()
                        && usage(id)?.is_some_and(|value| value.started - value.exited == 1)
                    {
                        return Ok(exit.unwrap_or(0));
                    }
                    return Err("guardian_release_unconfirmed".into());
                }
                Ok(FramePoll::Pending) => {}
                Err(_) => {
                    drain(id, Some(std::process::id()))?;
                    return Ok(137);
                }
            }
        }
    }

    #[cfg(test)]
    #[test]
    fn mach_control_fallback_rejects_a_stale_audit_identity_before_terminating() {
        let mut child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let version = unique(child.id() as i32).unwrap().unwrap().version as u32;
        let stale = stop_task_by_identity(child.id() as i32, version.wrapping_add(1));
        if let Err(error) = stale {
            let _ = child.kill();
            let _ = child.wait();
            panic!(
                "minimum-macOS task-control authority must be verified on the signed app: {error}"
            );
        }
        assert!(!stale.unwrap());
        assert!(
            child.try_wait().unwrap().is_none(),
            "stale identity must leave the task alive"
        );
        let result = stop_task_by_identity(child.id() as i32, version);
        if result.as_ref().is_err() {
            let _ = child.kill();
        }
        assert!(result.unwrap());
        let deadline = Instant::now() + Duration::from_secs(5);
        while child.try_wait().unwrap().is_none() {
            assert!(
                Instant::now() < deadline,
                "task right did not terminate its exact owner"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn platform_record(
        launch: &super::super::Launch,
        boot: &str,
        label: &str,
        domain: &str,
        id: Option<u64>,
        released: bool,
    ) -> Result<(), String> {
        if !launch.durable {
            return Ok(());
        }
        let mut record = super::super::load_record(launch)?;
        let attempts = record["attempts"]
            .as_array_mut()
            .ok_or("guardian_attempt_missing")?;
        let attempt = attempts
            .iter_mut()
            .find(|attempt| {
                attempt["attemptId"] == launch.attempt_id
                    && attempt["processIdentity"] == launch.process_identity
            })
            .ok_or("guardian_attempt_missing")?;
        if attempt["phase"] != "armed" {
            return Err("guardian_attempt_scope_mismatch".into());
        }
        for (key, value) in [
            ("platform", json!("macos-coalition")),
            ("bootSession", json!(boot)),
            ("serviceLabel", json!(label)),
            ("serviceDomain", json!(domain)),
            ("coalitionId", json!(id)),
            ("launchReleased", json!(released)),
        ] {
            attempt[key] = value;
        }
        super::super::save(&launch.record_path, &record)
    }

    fn publish_closed(launch: &super::super::Launch) {
        // Live kernel closure is truthful even when durable storage fails. A
        // later observer can retry recording this same immutable coalition.
        let _ = super::super::close_attempt(launch);
        super::super::contained(launch);
    }

    pub(super) fn run_owned(
        launch: &super::super::Launch,
        ended: &AtomicBool,
    ) -> Result<i32, String> {
        // Missing optional stop APIs never change the model's execution grant.
        // Closure stays unproved if the OS later refuses an orphan stop.
        if !super::super::controller_allowed(launch, ended)? {
            super::super::arm(launch, &super::super::initial_owner_birth(launch)?)?;
            publish_closed(launch);
            return Ok(137);
        }
        let birth = owner_birth(launch.owner_pid)?.ok_or("guardian_owner_unavailable")?;
        let boot = boot_session()?;
        let label = service_label(&launch.process_identity)?;
        // SAFETY: getuid returns the current user domain, never an authorization grant.
        let domain = format!("gui/{}", unsafe { libc::getuid() });
        let target = format!("{domain}/{label}");
        // A random suffix: another user on the Mac could pre-create a
        // predictable `/tmp/codevalanche-turn-<id>` and make the turn fail to
        // start (security review 1.1.17). `/tmp` stays, because the per-user
        // $TMPDIR is too long for a Unix socket path.
        let suffix = {
            use std::io::Read;
            let mut bytes = [0u8; 8];
            fs::File::open("/dev/urandom")
                .and_then(|mut source| source.read_exact(&mut bytes))
                .map_err(|_| "guardian_socket_directory_unavailable")?;
            bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>()
        };
        let directory = PathBuf::from("/tmp")
            .join(format!("codevalanche-turn-{}-{suffix}", launch.process_identity));
        fs::create_dir(&directory).map_err(|_| "guardian_socket_directory_unavailable")?;
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .map_err(|_| "guardian_socket_directory_unavailable")?;
        let socket = directory.join("channel");
        let listener = UnixListener::bind(&socket).map_err(|_| "guardian_channel_unavailable")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "guardian_channel_unavailable")?;
        let path = directory.join("launch.plist");
        let nonce = if launch.durable {
            &launch.ticket
        } else {
            &launch.process_identity
        };
        let source = plist(
            &std::env::current_exe().map_err(|_| "guardian_executable_unavailable")?,
            &socket,
            nonce,
            &label,
        )?;
        let mut file = codevalanche_fs_journal::atomic::create_new_private_handle(&path)
            .map_err(|_| "guardian_launchd_record_unavailable")?;
        file.write_all(source.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "guardian_launchd_record_unavailable")?;
        super::super::arm_with_metadata(
            launch,
            &birth,
            json!({"platform":"macos-coalition","bootSession":boot,"serviceLabel":label,
            "serviceDomain":domain,"coalitionId":null,"launchReleased":false}),
        )?;
        if !super::super::wait_for_resume(launch, ended)? {
            publish_closed(launch);
            return Ok(137);
        }
        let mut stream;
        let id;
        let target_started;
        {
            // This lock spans launchd creation and the provider exec barrier.
            // An orphan observer cannot publish a closure and then race a late
            // still-authorized launch into the supposedly restored folder.
            let _guard = if launch.durable {
                Some(super::super::guard(launch)?)
            } else {
                None
            };
            platform_record(launch, &boot, &label, &domain, None, false)?;
            if ended.load(Ordering::Acquire) {
                return Err("guardian_owner_ended_before_launch".into());
            }
            let result = command(&[
                "bootstrap",
                &domain,
                path.to_str().ok_or("guardian_launchd_record_invalid")?,
            ])?;
            if !result.status.success() {
                return Err("guardian_launchd_bootstrap_failed".into());
            }
            let deadline = Instant::now() + Duration::from_secs(10);
            stream = loop {
                match listener.accept() {
                    Ok((value, _)) => break value,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(_) => return Err("guardian_channel_unavailable".into()),
                }
                if Instant::now() >= deadline {
                    return Err("guardian_channel_unavailable".into());
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .map_err(|_| "guardian_channel_unavailable")?;
            let hello = read_frame(&mut stream)?;
            let peer = peer_pid(&stream)?;
            let info = command(&["print", &target])?;
            if !info.status.success()
                || service_pid(&String::from_utf8_lossy(&info.stdout))? != peer
                || hello["nonce"] != *nonce
                || hello["pid"].as_u64() != Some(u64::from(peer))
            {
                return Err("guardian_channel_peer_unverified".into());
            }
            id = coalition(peer)?.ok_or("guardian_coalition_identity_unavailable")?;
            if coalition(std::process::id())? == Some(id) {
                return Err("guardian_coalition_not_dedicated".into());
            }
            platform_record(launch, &boot, &label, &domain, Some(id), false)?;
            if ended.load(Ordering::Acquire) {
                stop_service(&target)?;
                drain(id, None)?;
                return Err("guardian_owner_ended_before_launch".into());
            }
            platform_record(launch, &boot, &label, &domain, Some(id), true)?;
            send_fds(&stream, [0, 1, 2])?;
            let env = std::env::vars_os()
                .map(|(key, value)| (key.as_bytes().to_vec(), value.as_bytes().to_vec()))
                .collect();
            // Once any launch payload is released, a transport error cannot
            // authorize a second launch by claiming the target never started.
            super::super::target_may_start();
            write_frame(
                &mut stream,
                &ProviderLaunch {
                    executable: launch.executable.clone(),
                    args: launch.args.clone(),
                    cwd: launch.cwd.clone(),
                    env,
                },
            )?;
            let started = read_frame(&mut stream)?;
            if started["spawned"] != true {
                return Err("guardian_target_spawn_failed".into());
            }
            let target = started["pid"]
                .as_u64()
                .and_then(|pid| u32::try_from(pid).ok())
                .filter(|pid| *pid > 0)
                .ok_or("guardian_target_identity_unavailable")?;
            let birth = started["birth"]
                .as_str()
                .filter(|birth| !birth.is_empty())
                .ok_or("guardian_target_identity_unavailable")?;
            target_started = (target, birth.to_owned());
        }
        // SAFETY: the real CLI already owns its SCM_RIGHTS input descriptor.
        // Keeping the controller's copy would conceal the CLI's stdin EOF/EPIPE
        // while detached descendants keep the coalition alive.
        unsafe {
            libc::close(0);
        }
        super::super::target_started(launch, target_started.0, Some(target_started.1));
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&socket);
        let _ = fs::remove_dir(&directory);
        stream
            .set_read_timeout(Some(Duration::from_millis(20)))
            .map_err(|_| "guardian_channel_unavailable")?;
        let mut exit = None;
        let mut released = false;
        let mut frames = FrameDecoder::default();
        loop {
            if ended.load(Ordering::Acquire)
                || super::super::live_owner_dead(launch).unwrap_or(false)
            {
                stop_service(&target)?;
                drain(id, None)?;
                publish_closed(launch);
                return Ok(137);
            }
            if exit.is_some()
                && !released
                && usage(id)?.is_some_and(|value| value.started - value.exited == 1)
            {
                write_frame(&mut stream, &json!({"release":true}))?;
                released = true;
            }
            if released && is_empty(id)? {
                stop_service(&target)?;
                if !is_empty(id)? {
                    return Err("guardian_child_stop_unconfirmed".into());
                }
                publish_closed(launch);
                return Ok(exit.unwrap_or(0));
            }
            match poll_frame(&mut stream, &mut frames)? {
                FramePoll::Closed => {
                    if !is_empty(id)? {
                        return Err("guardian_child_stop_unconfirmed".into());
                    }
                    if exit.is_none() {
                        return Err("guardian_target_exit_unavailable".into());
                    }
                    released = true;
                }
                FramePoll::Frame(reply) => {
                    let code = reply["exitCode"]
                        .as_i64()
                        .filter(|code| (-255..=255).contains(code))
                        .ok_or("guardian_target_exit_invalid")?;
                    super::super::target_exited(launch, code as i32);
                    exit = Some(code as i32);
                }
                FramePoll::Pending => {}
            }
        }
    }

    pub(super) fn reconcile(
        launch: &super::super::Launch,
        record: &mut Value,
        _owner_dead: bool,
    ) -> Result<(), String> {
        let boot = boot_session()?;
        let uid = unsafe { libc::getuid() };
        let owners = record["attempts"]
            .as_array()
            .ok_or("guardian_attempt_missing")?
            .iter()
            .filter(|attempt| {
                attempt["phase"] != "closed" && attempt["platform"] == "macos-coalition"
            })
            .map(|attempt| {
                let identity = attempt["processIdentity"]
                    .as_str()
                    .ok_or("guardian_process_identity_invalid")?;
                Ok((
                    identity.to_owned(),
                    super::super::writer_owner_dead(launch, record, identity)?,
                ))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let attempts = record["attempts"]
            .as_array_mut()
            .ok_or("guardian_attempt_missing")?;
        for attempt in attempts
            .iter_mut()
            .filter(|attempt| attempt["phase"] != "closed")
        {
            if attempt["platform"] != "macos-coalition" {
                continue;
            }
            let owner_dead = owners
                .iter()
                .find(|(identity, _)| attempt["processIdentity"] == *identity)
                .map(|(_, dead)| *dead)
                .ok_or("guardian_owner_identity_unavailable")?;
            let expected_boot = attempt["bootSession"]
                .as_str()
                .filter(|value| super::super::uuid(value))
                .ok_or("guardian_boot_identity_missing")?;
            if !expected_boot.eq_ignore_ascii_case(&boot) {
                attempt["phase"] = json!("closed");
                continue;
            }
            let expected_label = service_label(
                attempt["processIdentity"]
                    .as_str()
                    .ok_or("guardian_process_identity_invalid")?,
            )?;
            if attempt["serviceLabel"] != expected_label
                || attempt["serviceDomain"] != format!("gui/{uid}")
            {
                return Err("guardian_coalition_scope_mismatch".into());
            }
            let target = format!("gui/{uid}/{expected_label}");
            if attempt["launchReleased"] == false && attempt["coalitionId"].is_null() {
                if owner_dead {
                    stop_service(&target)?;
                    attempt["phase"] = json!("closed");
                }
                continue;
            }
            let (id, _, _) = checked_metadata(
                attempt,
                attempt["processIdentity"]
                    .as_str()
                    .ok_or("guardian_process_identity_invalid")?,
                uid,
            )?;
            if owner_dead {
                stop_service(&target)?;
                drain(id, None)?;
            }
            if is_empty(id)? {
                attempt["phase"] = json!("closed");
            }
        }
        super::super::save(&launch.record_path, record)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_child_dispatch_refuses_incomplete_or_forged_arguments() {
        assert!(entry(&["helper".into(), "--unrelated".into()]).is_none());
        assert!(entry(&["helper".into(), CHILD_MODE.into()])
            .unwrap()
            .is_err());
        assert!(entry(&[
            "helper".into(),
            CHILD_MODE.into(),
            "/tmp/channel".into(),
            "forged".into()
        ])
        .unwrap()
        .is_err());
    }

    #[test]
    fn partial_control_frames_survive_poll_timeouts_and_keep_message_boundaries() {
        let first = serde_json::to_vec(&json!({"exitCode":42})).unwrap();
        let second = serde_json::to_vec(&json!({"release":true})).unwrap();
        let mut bytes = (first.len() as u32).to_be_bytes().to_vec();
        bytes.extend(first);
        bytes.extend((second.len() as u32).to_be_bytes());
        bytes.extend(second);
        let mut decoder = FrameDecoder::default();
        for byte in &bytes[..5] {
            decoder.push(&[*byte]).unwrap();
            assert!(decoder.next().unwrap().is_none());
        }
        assert!(decoder.partial());
        decoder.push(&bytes[5..]).unwrap();
        assert_eq!(decoder.next().unwrap(), Some(json!({"exitCode":42})));
        assert_eq!(decoder.next().unwrap(), Some(json!({"release":true})));
        assert!(decoder.next().unwrap().is_none());
        decoder
            .push(&((PAYLOAD_LIMIT + 1) as u32).to_be_bytes())
            .unwrap();
        assert!(decoder.next().is_err());
    }

    #[test]
    fn a_mach_task_port_must_match_the_exact_audit_identity_before_termination() {
        let mut token = [0u32; 8];
        token[5] = 72;
        token[7] = 17;
        assert!(task_token_matches(&token, 72, 17));
        assert!(!task_token_matches(&token, 73, 17));
        assert!(!task_token_matches(&token, 72, 18));
    }

    #[test]
    fn a_reused_pid_never_authorizes_signalling_the_new_process() {
        assert_eq!(signal_version((72, 17), (72, 17)), Some(17));
        assert_eq!(signal_version((72, 17), (73, 18)), None);
        assert_eq!(signal_version((72, 17), (73, 17)), None);
        assert_eq!(signal_version((72, 17), (72, 18)), None);
    }

    #[test]
    fn provider_environment_preserves_non_utf8_unix_bytes() {
        let payload = ProviderLaunch {
            executable: "/official/cli".into(),
            args: vec![],
            cwd: "/workspace".into(),
            env: vec![(b"NATIVE_KEY".to_vec(), vec![0xff, 0xfe, b'x'])],
        };
        let bytes = serde_json::to_vec(&payload).unwrap();
        let back: ProviderLaunch = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(back.env, payload.env);
    }

    #[test]
    fn a_pid_scan_is_never_the_empty_oracle() {
        assert!(!empty_count(7, 6).unwrap());
        assert!(empty_count(7, 7).unwrap());
        assert!(empty_count(7, 8).is_err());
    }
    #[test]
    fn launchd_scope_is_exact_and_boot_bound() {
        let identity = "12345678-1234-4234-8234-123456789abc";
        let value = json!({"platform":"macos-coalition","coalitionId":17,"bootSession":identity,"serviceLabel":service_label(identity).unwrap(),"serviceDomain":"gui/501"});
        assert_eq!(checked_metadata(&value, identity, 501).unwrap().0, 17);
        assert!(checked_metadata(&value, identity, 502).is_err());
        let mut wrong = value.clone();
        wrong["serviceLabel"] = json!("somebody.else");
        assert!(checked_metadata(&wrong, identity, 501).is_err());
        assert!(service_label("../escape").is_err());
    }
    #[test]
    fn launchd_pid_output_must_be_unambiguous() {
        assert_eq!(service_pid("job = {\n\tpid = 71\n}\n").unwrap(), 71);
        assert!(service_pid("pid = 71\n pid = 72").is_err());
        assert!(service_pid("pid = 0").is_err());
    }
    #[test]
    fn launch_plist_never_contains_provider_environment_or_model_prompt() {
        let source = plist(
            Path::new("/Applications/An & App/helper"),
            Path::new("/tmp/owned/channel"),
            "nonce",
            "label",
        )
        .unwrap();
        assert!(source.contains("An &amp; App"));
        assert!(!source.contains("EnvironmentVariables"));
        assert!(source.contains("LaunchOnlyOnce"));
        assert!(source.contains("AbandonProcessGroup"));
        let payload = ProviderLaunch {
            executable: "/official/cli".into(),
            args: vec!["--mode".into(), "șir cu spații".into()],
            cwd: "/workspace".into(),
            env: vec![(b"PRIVATE_KEY".to_vec(), b"memory only".to_vec())],
        };
        let bytes = serde_json::to_vec(&payload).unwrap();
        let back: ProviderLaunch = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(back.env, payload.env);
        assert_eq!(back.args, payload.args);
    }
}

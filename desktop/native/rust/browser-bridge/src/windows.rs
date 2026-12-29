//! Per-SID local named pipe. Both ends run the same shell in different modes.
//! Check the peer executable before exchanging any application data.
use std::{
    io,
    os::windows::{ffi::OsStringExt, io::AsRawHandle},
    ptr::null_mut,
};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, LocalFree, ERROR_PIPE_BUSY},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    },
    System::{
        Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
        Threading::{
            GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};

fn current_sid() -> io::Result<String> {
    // SAFETY: the two-pass query yields a pointer-aligned TOKEN_USER buffer.
    // The SID is converted while that buffer is live and freed with LocalFree.
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut n = 0;
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut n);
        let mut buffer = vec![0usize; (n as usize).div_ceil(size_of::<usize>())];
        let ok = GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), n, &mut n);
        let err = io::Error::last_os_error();
        CloseHandle(token);
        if ok == 0 || (n as usize) < size_of::<TOKEN_USER>() {
            return Err(err);
        }
        let sid = (*(buffer.as_ptr().cast::<TOKEN_USER>())).User.Sid;
        let mut wide = null_mut();
        if ConvertSidToStringSidW(sid, &mut wide) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut len = 0;
        while *wide.add(len) != 0 {
            len += 1
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(wide, len));
        LocalFree(wide.cast());
        Ok(s)
    }
}

fn pipe_name(sid: &str) -> io::Result<String> {
    Ok(format!(
        r"\\.\pipe\com.codevalanche.browser.{sid}.{:016x}",
        super::installation_id()?
    ))
}

fn create(first: bool) -> io::Result<NamedPipeServer> {
    let sid = current_sid()?;
    let name = pipe_name(&sid)?;
    let sddl: Vec<u16> = format!("D:P(A;;GA;;;{sid})")
        .encode_utf16()
        .chain(Some(0))
        .collect();
    // SAFETY: non-inheritable DACL and descriptor live through CreateNamedPipe.
    // No default-security fallback if either the SID or DACL is unavailable.
    unsafe {
        let mut sd = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let result = ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(&name, (&raw mut sa).cast());
        LocalFree(sd);
        result
    }
}

fn check_peer(pipe: &impl AsRawHandle, server: bool) -> io::Result<()> {
    let mut pid = 0;
    let mut buffer = vec![0u16; 32768];
    let mut n = 32768;
    // SAFETY: the caller keeps the pipe alive, the path buffer holds n UTF16 units,
    // the kernel supplies the peer PID and we close our process handle on all paths.
    unsafe {
        let query = if server {
            GetNamedPipeServerProcessId
        } else {
            GetNamedPipeClientProcessId
        };
        if query(pipe.as_raw_handle(), &mut pid) == 0 {
            return Err(io::Error::last_os_error());
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let ok = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut n);
        let err = io::Error::last_os_error();
        CloseHandle(process);
        if ok == 0 {
            return Err(err);
        }
    }
    buffer.truncate(n as usize);
    let path = std::ffi::OsString::from_wide(&buffer);
    if std::fs::canonicalize(path)? != std::env::current_exe()?.canonicalize()? {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

pub struct PeerListener(NamedPipeServer);
impl PeerListener {
    pub fn bind() -> io::Result<Self> {
        create(true).map(Self)
    }
    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        loop {
            self.0.connect().await?;
            let next = create(false)?;
            let peer = std::mem::replace(&mut self.0, next);
            if check_peer(&peer, false).is_ok() {
                return Ok(peer);
            }
        }
    }
}
pub async fn connect() -> io::Result<NamedPipeClient> {
    let name = pipe_name(&current_sid()?)?;
    // Two profiles can connect at once before the replacement instance has
    // been created. Retry only the unopened pipe, never a browser request.
    for _ in 0..50 {
        match ClientOptions::new().open(&name) {
            Ok(peer) => {
                check_peer(&peer, true)?;
                return Ok(peer);
            }
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await
            }
            Err(error) => return Err(error),
        }
    }
    Err(io::ErrorKind::TimedOut.into())
}

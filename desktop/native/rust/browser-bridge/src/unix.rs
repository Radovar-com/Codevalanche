//! A short path for macOS sockaddr_un. Verify the owner of the enclosing
//! directory and the effective UID on BOTH ends, even when reusing an old socket.
use std::{
    fs, io,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::PathBuf,
};
use tokio::net::{UnixListener, UnixStream};

fn uid() -> u32 {
    // SAFETY: geteuid has no arguments or preconditions.
    unsafe { libc::geteuid() }
}
fn path() -> io::Result<PathBuf> {
    let dir = PathBuf::from(format!(
        "/tmp/codevalanche-browser-{}-{:016x}",
        uid(),
        super::installation_id()?
    ));
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    let metadata = fs::symlink_metadata(&dir)?;
    if !metadata.is_dir() || metadata.uid() != uid() || metadata.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(dir.join("bridge.sock"))
}
fn check(stream: UnixStream) -> io::Result<UnixStream> {
    let peer = stream.peer_cred()?;
    if peer.uid() != uid() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    #[cfg(target_os = "linux")]
    {
        let pid = peer.pid().ok_or(io::ErrorKind::PermissionDenied)?;
        if fs::read_link(format!("/proc/{pid}/exe"))? != std::env::current_exe()? {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
        let pid = peer.pid().ok_or(io::ErrorKind::PermissionDenied)?;
        let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: peer_cred supplied the PID, the output points to a buffer of
        // PROC_PIDPATHINFO_MAXSIZE bytes and is consumed only on success.
        let len = unsafe {
            libc::proc_pidpath(
                pid,
                path.as_mut_ptr().cast(),
                libc::PROC_PIDPATHINFO_MAXSIZE as u32,
            )
        };
        if len <= 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        path.truncate(len as usize);
        if path.last() == Some(&0) {
            path.pop();
        }
        if fs::canonicalize(OsStr::from_bytes(&path))? != std::env::current_exe()?.canonicalize()? {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(stream)
}
pub struct PeerListener {
    inner: UnixListener,
    path: PathBuf,
    _lock: fs::File,
}
impl PeerListener {
    pub fn bind() -> io::Result<Self> {
        let path = path()?;
        // The private directory is specific to this installation. Lock it
        // directly, without creating or following a separate lock file.
        let lock = fs::File::open(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
        lock.try_lock().map_err(io::Error::from)?;
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.file_type().is_socket() || meta.uid() != uid() {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            fs::remove_file(&path)?;
        }
        let inner = UnixListener::bind(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        Ok(Self {
            inner,
            path,
            _lock: lock,
        })
    }
    pub async fn accept(&mut self) -> io::Result<UnixStream> {
        loop {
            if let Ok(peer) = check(self.inner.accept().await?.0) {
                return Ok(peer);
            }
        }
    }
}
impl Drop for PeerListener {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
pub async fn connect() -> io::Result<UnixStream> {
    check(UnixStream::connect(path()?).await?)
}

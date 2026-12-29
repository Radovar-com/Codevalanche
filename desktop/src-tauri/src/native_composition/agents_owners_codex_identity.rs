//! The Codex subscription route's thread identity
//! (`deriveCodevalancheDesktopCodexRuntimeIdentity`,
//! `lib/desktop/codevalancheDesktopCodexRuntimeIdentity.ts`): the account id,
//! and the rotation scope `fingerprintCodevalancheDesktopCodexCliSourceAuthority`
//! over the auth file's bytes, its Node `lstat(..., {bigint})` identity and
//! its CODEX_HOME's. A record Node wrote under this scope matches only when
//! every part is byte-exact, so each stat field is read as libuv reports it.
use codevalanche_agent_runtime::{runtime::plan_stores::codex_threads as store, AgentError, AgentResult};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path, sync::Arc};

const MAX_AUTH_JSON_BYTES: u64 = 1024 * 1024;

/// FN-2's trusted Codex runtime version for this profile, read per plan from
/// the live AI connections owner (never cached across a runtime update).
pub fn trusted_codex_version(values: &BTreeMap<String, String>) -> Arc<dyn Fn() -> Option<String> + Send + Sync> {
    let values = values.clone();
    Arc::new(move || {
        let map = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let owner = crate::native_route_extensions::ai_connections::prepare(&map)?;
        codevalanche_ai_connections::qualification::resolve_trusted_codex(&owner.snapshot().context)
            .ok()
            .map(|trusted| trusted.version)
    })
}

/// `Date.now()`.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `CodevalancheDesktopCodexRuntimeIdentityError`'s codes.
fn refusal(code: &str) -> AgentError {
    let code = format!("codex_runtime_identity_{code}");
    AgentError::new(409, &code, &code)
}

/// The fields of Node's bigint `lstat` the identities read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeStat {
    pub dev: u64,
    pub ino: u64,
    pub mode: u64,
    pub size: u64,
    pub nlink: u64,
    pub uid: Option<u32>,
    pub mtime_ns: i128,
    pub ctime_ns: i128,
    pub birthtime_ns: i128,
    pub directory: bool,
    pub file: bool,
    pub link: bool,
}
impl NodeStat {
    /// `codevalancheDesktopCodexCliFileIdentity`.
    pub fn file_identity(&self) -> String {
        store::file_identity(
            self.dev.into(),
            self.ino.into(),
            self.size.into(),
            self.mode.into(),
            self.mtime_ns,
            self.ctime_ns,
            self.birthtime_ns,
        )
    }
    /// `codevalancheDesktopCodexCliDirectoryIdentity`.
    pub fn directory_identity(&self) -> String {
        store::directory_identity(self.dev.into(), self.ino.into(), self.mode.into(), self.birthtime_ns)
    }
}

/// libuv's `uv_fs_lstat` on unix: statx, with a 0 birth time where the file
/// system records none.
#[cfg(unix)]
pub fn lstat(path: &Path) -> std::io::Result<NodeStat> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(path)?;
    let birthtime_ns = m
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i128)
        .unwrap_or(0);
    Ok(NodeStat {
        dev: m.dev(),
        ino: m.ino(),
        mode: u64::from(m.mode()),
        size: m.size(),
        nlink: m.nlink(),
        uid: Some(m.uid()),
        mtime_ns: m.mtime() as i128 * 1_000_000_000 + m.mtime_nsec() as i128,
        ctime_ns: m.ctime() as i128 * 1_000_000_000 + m.ctime_nsec() as i128,
        birthtime_ns,
        directory: m.file_type().is_dir(),
        file: m.file_type().is_file(),
        link: m.file_type().is_symlink(),
    })
}

/// libuv's `fs__stat_handle` on Windows (`do_lstat`): the volume serial, the
/// file index, `_S_IFDIR`/`_S_IFREG` with 0444 or 0666 permission bits by the
/// read-only attribute (a directory's size is 0), and the FILETIME stamps as
/// nanoseconds since the Unix epoch.
#[cfg(windows)]
pub fn lstat(path: &Path) -> std::io::Result<NodeStat> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION,
        FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let link = std::fs::symlink_metadata(path)?.file_type().is_symlink();
    let file = std::fs::OpenOptions::new()
        .access_mode(0x80) // FILE_READ_ATTRIBUTES
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let handle = file.as_raw_handle() as _;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        || unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                std::mem::size_of::<FILE_BASIC_INFO>() as u32,
            )
        } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    let attributes = info.dwFileAttributes;
    let directory = attributes & 0x10 != 0;
    let reparse = attributes & 0x400 != 0;
    let permissions = if attributes & 0x1 != 0 { 0o444 } else { 0o666 };
    let kind = if reparse { 0o120000 } else if directory { 0o040000 } else { 0o100000 };
    let nanos = |v: i64| (v as i128 - 116_444_736_000_000_000i128) * 100;
    Ok(NodeStat {
        dev: u64::from(info.dwVolumeSerialNumber),
        ino: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        mode: kind | permissions,
        size: if directory && !reparse { 0 } else { (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow) },
        nlink: u64::from(info.nNumberOfLinks),
        uid: None,
        mtime_ns: nanos(basic.LastWriteTime),
        ctime_ns: nanos(basic.ChangeTime),
        birthtime_ns: nanos(basic.CreationTime),
        directory: directory && !reparse,
        file: !directory && !reparse,
        link: link || reparse,
    })
}

/// `codevalancheDesktopCodexCliSamePath`.
fn same_path(left: &str, right: &str) -> bool {
    let flavor = store::PathFlavor::native();
    let normalize = |value: &str| {
        let resolved = store::resolve(value, flavor).replace('\\', "/");
        if flavor == store::PathFlavor::Windows { resolved.to_lowercase() } else { resolved }
    };
    normalize(left) == normalize(right)
}
/// `realpathSync`: the physical path, without Windows' verbatim prefix.
fn realpath(path: &str) -> Option<String> {
    let real = std::fs::canonicalize(path).ok()?.to_string_lossy().into_owned();
    Some(match real.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => real.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(real),
    })
}
/// `hasSafeAuthPermissions`: private to this user (always true on Windows).
fn safe_permissions(stat: &NodeStat) -> bool {
    #[cfg(unix)]
    {
        stat.uid == Some(unsafe { libc::getuid() }) && stat.mode & 0o077 == 0
    }
    #[cfg(not(unix))]
    {
        let _ = stat;
        true
    }
}

/// `deriveCodevalancheDesktopCodexRuntimeIdentity`: refuses `auth_absent`,
/// `auth_invalid`, `auth_unsupported` or `reconnect_required` exactly where
/// Node does. The renewal Node then attempts runs before this, where the run's
/// home is chosen (`codex_home::run_home_for_account`).
pub fn subscription_identity(codex_home: &str, model_id: &str, now_ms: i64) -> AgentResult<store::ThreadIdentity> {
    let flavor = store::PathFlavor::native();
    if !store::is_absolute(codex_home, flavor) {
        return Err(refusal("auth_invalid"));
    }
    let home = store::resolve(codex_home, flavor);
    let absent_or_invalid = |e: std::io::Error| {
        refusal(if e.kind() == std::io::ErrorKind::NotFound { "auth_absent" } else { "auth_invalid" })
    };
    let home_stat = lstat(Path::new(&home)).map_err(absent_or_invalid)?;
    let real_home = realpath(&home).ok_or_else(|| refusal("auth_invalid"))?;
    if home_stat.link || !home_stat.directory || !same_path(&home, &real_home) {
        return Err(refusal("auth_invalid"));
    }
    let separator = if flavor == store::PathFlavor::Windows { '\\' } else { '/' };
    let auth_file = format!("{}{separator}auth.json", home.trim_end_matches(['/', '\\']));
    let auth_stat = lstat(Path::new(&auth_file)).map_err(absent_or_invalid)?;
    let real_auth = realpath(&auth_file).ok_or_else(|| refusal("auth_invalid"))?;
    if auth_stat.link
        || !auth_stat.file
        || auth_stat.nlink != 1
        || auth_stat.size == 0
        || auth_stat.size > MAX_AUTH_JSON_BYTES
        || !same_path(&auth_file, &real_auth)
        || !safe_permissions(&auth_stat)
    {
        return Err(refusal("auth_invalid"));
    }
    let bytes = std::fs::read(&auth_file).map_err(|_| refusal("auth_invalid"))?;
    use codevalanche_ai_connections::accounts::profiles::{inspect_codex_auth_bytes, CodexAuthState};
    let account_id = match inspect_codex_auth_bytes(&bytes, now_ms) {
        CodexAuthState::Ready { account_id } => account_id,
        CodexAuthState::Unsupported => return Err(refusal("auth_unsupported")),
        CodexAuthState::ReconnectRequired => return Err(refusal("reconnect_required")),
        CodexAuthState::Invalid => return Err(refusal("auth_invalid")),
    };
    let sha256 = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>();
    let credential_scope = store::subscription_credential_scope(
        &account_id,
        &sha256,
        &auth_stat.file_identity(),
        &home_stat.directory_identity(),
    );
    Ok(store::ThreadIdentity {
        account: store::AccountIdentity {
            driver_id: "codex".into(),
            account_ref: Some(account_id),
            credential_scope,
        },
        model_id: model_id.to_owned(),
        codex_home: home,
        connection_id: None,
    })
}

#[cfg(test)]
#[path = "agents_owners_codex_identity_tests.rs"]
pub(crate) mod tests;

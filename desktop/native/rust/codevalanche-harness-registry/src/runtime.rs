//! Runtime inventory facts and executable identity for a harness target: the
//! checks `_projectsTargetRegistry.ts` (`configure`) and
//! `_projectsResourceRuntimeBinding.ts` (`resources=1`) both make over the
//! runtime inventory, and `readCodevalancheDesktopProjectsExecutableIdentity`.
//!
//! The inventory itself is FN-2's (`ModelsService::runtime_inventory`); this
//! module only reads it, so the target, the resource binding and the models
//! feed judge the same observation.
use host_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

/// ECMAScript `Number.prototype.toString()` for a finite double, as `join`
/// and `JSON.stringify` print it: an integral value below 1e21 has no
/// fraction, any other value in [1e-7, 1e21) is the shortest round-trip
/// decimal (which is what Rust's `Display` prints).
pub fn js_number(value: f64) -> String {
    if value == 0.0 {
        return "0".into();
    }
    if value.fract() == 0.0 && value.abs() < 1e21 {
        return format!("{}", value as i128);
    }
    if value.abs() >= 1e21 || value.abs() < 1e-6 {
        // Exponent form; not reached by file stamps.
        let text = format!("{value:e}");
        return match text.split_once('e') {
            Some((mantissa, exponent)) if !exponent.starts_with('-') => format!("{mantissa}e+{exponent}"),
            _ => text,
        };
    }
    format!("{value}")
}

/// The `Stats` numbers Node's non-bigint `lstat`/`fstat` report:
/// `dev`, `ino`, `size`, `mtimeMs` and `ctimeMs`, each a double.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StatNumbers {
    pub dev: f64,
    pub ino: f64,
    pub size: f64,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
}
impl StatNumbers {
    #[cfg(unix)]
    pub fn of(meta: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        // `msFromTimeSpec(sec, nsec) = sec * 1e3 + nsec / 1e6`.
        let ms = |sec: i64, nsec: i64| sec as f64 * 1e3 + nsec as f64 / 1e6;
        Self {
            dev: meta.dev() as f64,
            ino: meta.ino() as f64,
            size: meta.size() as f64,
            mtime_ms: ms(meta.mtime(), meta.mtime_nsec()),
            ctime_ms: ms(meta.ctime(), meta.ctime_nsec()),
        }
    }
    #[cfg(unix)]
    pub fn of_file(file: &fs::File) -> std::io::Result<Self> {
        file.metadata().map(|meta| Self::of(&meta))
    }
    /// `lstat`: the link itself, never its target.
    #[cfg(unix)]
    pub fn of_path(path: &Path) -> std::io::Result<Self> {
        fs::symlink_metadata(path).map(|meta| Self::of(&meta))
    }
    /// libuv's `fs__stat_handle`: the volume serial and file index from the
    /// handle (std's `Metadata` has them only on nightly, and never for a
    /// path-based `symlink_metadata`), mtime from LastWriteTime, ctime from
    /// ChangeTime.
    #[cfg(windows)]
    pub fn of_file(file: &fs::File) -> std::io::Result<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
        };
        let handle = file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
        // SAFETY: both structs are plain data filled by the calls; the handle is
        // owned by `file` and outlives them.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
        let read = unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                std::mem::size_of::<FILE_BASIC_INFO>() as u32,
            )
        };
        if read == 0 {
            return Err(std::io::Error::last_os_error());
        }
        // libuv: FILETIME (100 ns since 1601) to a timespec, then the same formula.
        let ms = |filetime: i64| {
            let since_epoch = filetime - 116_444_736_000_000_000;
            let sec = since_epoch.div_euclid(10_000_000);
            let nsec = since_epoch.rem_euclid(10_000_000) * 100;
            sec as f64 * 1e3 + nsec as f64 / 1e6
        };
        let wide = |high: u32, low: u32| ((u64::from(high) << 32) | u64::from(low)) as f64;
        Ok(Self {
            dev: f64::from(info.dwVolumeSerialNumber),
            ino: wide(info.nFileIndexHigh, info.nFileIndexLow),
            size: wide(info.nFileSizeHigh, info.nFileSizeLow),
            mtime_ms: ms(basic.LastWriteTime),
            ctime_ms: ms(basic.ChangeTime),
        })
    }
    /// `lstat`: opened as the reparse point itself, attributes only.
    #[cfg(windows)]
    pub fn of_path(path: &Path) -> std::io::Result<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        };
        let file = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        Self::of_file(&file)
    }
    /// `[dev, ino, size, mtimeMs, ctimeMs].join(":")`.
    pub fn identity(&self) -> String {
        [self.dev, self.ino, self.size, self.mtime_ms, self.ctime_ms].map(js_number).join(":")
    }
}

/// What a target fingerprint records about the harness binary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecutableIdentity {
    /// sha256 of the executable's bytes, lowercase hex.
    pub binary_sha256: String,
    /// `projectsNativeHash(fileIdentity)`: sha256 of the JSON string of the identity.
    pub incarnation: String,
}

/// `readCodevalancheDesktopProjectsExecutableIdentity`. Refusals are Node's
/// error messages (`projects_native_executable_unqualified`,
/// `projects_native_executable_changed`); a file that cannot be read at all is
/// `projects_native_executable_unreadable` (Node throws the raw fs error).
pub fn executable_identity(executable: &Path) -> Result<ExecutableIdentity, &'static str> {
    const UNREADABLE: &str = "projects_native_executable_unreadable";
    const CHANGED: &str = "projects_native_executable_changed";
    let before = fs::symlink_metadata(executable).map_err(|_| UNREADABLE)?;
    if !before.file_type().is_file() {
        return Err("projects_native_executable_unqualified");
    }
    let before = StatNumbers::of_path(executable).map_err(|_| UNREADABLE)?.identity();
    let mut file = fs::File::open(executable).map_err(|_| UNREADABLE)?;
    let opened = |file: &fs::File| StatNumbers::of_file(file).map(|n| n.identity()).map_err(|_| UNREADABLE);
    if opened(&file)? != before {
        return Err(CHANGED);
    }
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|_| UNREADABLE)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    let after = StatNumbers::of_path(executable).map(|n| n.identity()).map_err(|_| UNREADABLE)?;
    if after != before || opened(&file)? != before {
        return Err(CHANGED);
    }
    Ok(ExecutableIdentity {
        binary_sha256: hex(&hash.finalize()),
        incarnation: hex(&Sha256::digest(host_json::to_string(&after).expect("string").as_bytes())),
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The CLI row of the runtime inventory that executes a harness.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HarnessCli {
    pub harness_id: String,
    pub cli_id: String,
    pub executable_path: String,
    pub detected_version: String,
    /// `ready` or `auth_required`.
    pub state: String,
}

/// The executability check both Projects target paths make: the harness is in
/// the registry, `integrated`, names a CLI, and the inventory's row for that
/// CLI has an executable, a detected version, a `ready`/`auth_required` state
/// and a compatibility other than `unsupported`/`version_unreadable`.
///
/// `enabled_provider`, when given, also requires that provider's row to be
/// effectively enabled (`configure` checks the model's driver; the resource
/// binding does not).
///
/// Refusals: `projects_target_route_unsupported` (registry) and
/// `projects_native_runtime_unqualified` (inventory), Node's codes.
pub fn harness_cli(inventory: &Value, harness_id: &str, enabled_provider: Option<&str>) -> Result<HarnessCli, &'static str> {
    let harness = super::find(harness_id).filter(|d| d.integrated()).ok_or("projects_target_route_unsupported")?;
    let cli_id = harness.cli_id.as_deref().ok_or("projects_target_route_unsupported")?;
    let providers = inventory["providers"].as_array().map(Vec::as_slice).unwrap_or_default();
    let cli = providers.iter().map(|p| &p["cli"]).find(|cli| cli.is_object() && cli["cliId"] == cli_id);
    let unqualified = "projects_native_runtime_unqualified";
    if let Some(provider) = enabled_provider {
        let row = providers.iter().find(|p| p["providerId"] == provider);
        if !row.is_some_and(|p| truthy(&p["settings"]["effectiveEnabled"])) {
            return Err(unqualified);
        }
    }
    let cli = cli.ok_or(unqualified)?;
    let text = |key: &str| cli[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let state = cli["state"].as_str().unwrap_or_default();
    let compatibility = cli["compatibility"]["kind"].as_str().unwrap_or_default();
    match (text("executablePath"), text("detectedVersion")) {
        (Some(executable_path), Some(detected_version))
            if matches!(state, "ready" | "auth_required") && !matches!(compatibility, "unsupported" | "version_unreadable") =>
        {
            Ok(HarnessCli {
                harness_id: harness.id.clone(),
                cli_id: cli_id.to_owned(),
                executable_path,
                detected_version,
                state: state.to_owned(),
            })
        }
        _ => Err(unqualified),
    }
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

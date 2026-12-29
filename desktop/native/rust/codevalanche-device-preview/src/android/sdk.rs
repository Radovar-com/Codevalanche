//! `codevalancheAndroidSdk.ts`.
use super::contracts::{Failure, Image, Result, Sdk};
use crate::js;
use regex::Regex;
use std::{
    cmp::Ordering,
    path::{Path, PathBuf},
    sync::OnceLock,
};

pub const AVD_STORAGE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
pub const FREE_DISK_FLOOR_BYTES: u64 = 15 * 1024 * 1024 * 1024;
/// 8 GiB for the private Pixel's writable data plus 15 GiB left free for the host.
pub const DEVICE_REQUIRED_BYTES: u64 = AVD_STORAGE_BYTES + FREE_DISK_FLOOR_BYTES;

fn refusal() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)(?-u:\b)(?:not|disabled|unavailable|unsupported|failed|failure|error|cannot)(?-u:\b)").unwrap())
}
fn mac_version() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)^Hypervisor\.Framework OS X Version [0-9]+(?:\.[0-9]+)*$").unwrap())
}
fn usable() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)^(?:WHPX|AEHD|GVM|KVM|HAXM|Hypervisor\.Framework)(?-u:\b)[^\r\n]*(?-u:\b)(?:installed and usable|is usable)[.!]?$").unwrap())
}

/// `isAndroidAccelerationUsable`.
pub fn acceleration_usable(output: &str) -> bool {
    if refusal().is_match(output) {
        return false;
    }
    // Google's documented macOS success uses framed status 0 and the HVF version.
    let lines: Vec<&str> = output.split('\n').map(|line| js::trim(line.strip_suffix('\r').unwrap_or(line))).collect();
    let mac = lines.iter().enumerate().any(|(at, line)| {
        *line == "accel:"
            && lines.get(at + 1) == Some(&"0")
            && lines.get(at + 2).is_some_and(|next| mac_version().is_match(next))
            && lines.get(at + 3) == Some(&"accel")
    });
    mac || lines.iter().any(|line| usable().is_match(line))
}

#[derive(Clone, Debug, Default)]
pub struct DetectOptions {
    /// The environment the SDK roots are read from (`ANDROID_HOME`, `ANDROID_SDK_ROOT`, `LOCALAPPDATA`).
    pub env: std::collections::HashMap<String, String>,
    pub windows: bool,
    pub home: PathBuf,
    pub explicit: Option<PathBuf>,
}

fn is_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

pub fn realpath(path: &Path) -> Option<PathBuf> {
    let real = std::fs::canonicalize(path).ok()?;
    #[cfg(windows)]
    {
        let text = real.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return Some(PathBuf::from(rest));
            }
        }
    }
    Some(real)
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Piece {
    Mark(String),
    Number(u128),
    Word(String),
}
/// Collation pieces of ICU's numeric ordering for "en": punctuation before digits before letters.
fn pieces(text: &str) -> Vec<Piece> {
    let mut out = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut at = 0;
    while at < chars.len() {
        let c = chars[at];
        if c.is_ascii_digit() {
            let start = at;
            while at < chars.len() && chars[at].is_ascii_digit() {
                at += 1;
            }
            out.push(Piece::Number(chars[start..at].iter().collect::<String>().parse().unwrap_or(u128::MAX)));
        } else if c.is_alphabetic() {
            let start = at;
            while at < chars.len() && chars[at].is_alphabetic() {
                at += 1;
            }
            out.push(Piece::Word(chars[start..at].iter().collect::<String>().to_lowercase()));
        } else {
            out.push(Piece::Mark(c.to_string()));
            at += 1;
        }
    }
    out
}
fn locale_numeric(a: &str, b: &str) -> Ordering {
    pieces(a).cmp(&pieces(b)).then_with(|| b.cmp(a))
}

fn sdk_at(root: PathBuf, windows: bool) -> Option<Sdk> {
    let suffix = if windows { ".exe" } else { "" };
    let emulator = root.join("emulator").join(format!("emulator{suffix}"));
    let adb = root.join("platform-tools").join(format!("adb{suffix}"));
    if !is_file(&emulator) || !is_file(&adb) {
        return None;
    }
    let mut versions: Vec<String> = std::fs::read_dir(root.join("cmdline-tools"))
        .map(|entries| entries.filter_map(|entry| entry.ok()?.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    versions.sort();
    versions.sort_by(|a, b| {
        if a == "latest" {
            Ordering::Less
        } else if b == "latest" {
            Ordering::Greater
        } else {
            locale_numeric(b, a)
        }
    });
    let jar = versions
        .iter()
        .map(|version| root.join("cmdline-tools").join(version).join("lib").join("avdmanager-classpath.jar"))
        .find(|jar| is_file(jar));
    let mut images = Vec::new();
    let base = root.join("system-images");
    let mut names: Vec<String> = std::fs::read_dir(&base)
        .map(|entries| entries.filter_map(|entry| entry.ok()?.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    names.sort();
    let level = Regex::new(r"^android-[0-9]+(\.[0-9]+)?$").unwrap();
    for api in names.iter().filter(|name| level.is_match(name)) {
        // The tag the pane installs first; an Android Studio SDK may hold only a Play Store image.
        for tag in IMAGE_TAGS {
            for abi in ["x86_64", "arm64-v8a"] {
                if is_file(&base.join(api).join(tag).join(abi).join("source.properties")) {
                    images.push(Image {
                        id: format!("system-images;{api};{tag};{abi}"),
                        api: api[8..].parse().unwrap_or(f64::NAN),
                        abi: abi.into(),
                    });
                }
            }
        }
    }
    // Newest first; for one level, the tags in `IMAGE_TAGS` order (a stable sort keeps it).
    images.sort_by(|a, b| b.api.partial_cmp(&a.api).unwrap_or(Ordering::Equal));
    let text = |path: PathBuf| path.to_string_lossy().into_owned();
    Some(Sdk { root: text(root), emulator: text(emulator), adb: text(adb), avd_manager_jar: jar.map(text), images })
}

/// The system-image tags a device can be made from, in the order they are preferred.
pub const IMAGE_TAGS: [&str; 3] = ["google_apis", "google_apis_playstore", "default"];

/// `system-images;android-35;google_apis;x86_64` -> (`android-35`, `google_apis`, `x86_64`).
pub fn image_parts(id: &str) -> Option<(&str, &str, &str)> {
    let mut parts = id.split(';');
    let (kind, api, tag, abi) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    (kind == "system-images" && parts.next().is_none() && IMAGE_TAGS.contains(&tag) && ["x86_64", "arm64-v8a"].contains(&abi) && api.starts_with("android-"))
        .then_some((api, tag, abi))
}

/// `detectAndroidSdk`: the first root (the pane's own, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, then
/// Android Studio's own folder: `%LOCALAPPDATA%\Android\Sdk` on Windows, `~/Android/Sdk` on
/// Linux, `~/Library/Android/sdk` on macOS) with an emulator, adb and a system image; when
/// none has an image, the first with an emulator and adb.
pub fn detect(options: &DetectOptions) -> Option<Sdk> {
    let env = |key: &str| options.env.get(key).filter(|value| !value.is_empty()).map(PathBuf::from);
    let fallback = if options.windows {
        env("LOCALAPPDATA").unwrap_or_else(|| options.home.join("AppData").join("Local")).join("Android").join("Sdk")
    } else if cfg!(target_os = "linux") {
        options.home.join("Android").join("Sdk")
    } else {
        options.home.join("Library").join("Android").join("sdk")
    };
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut first: Option<Sdk> = None;
    for candidate in [options.explicit.clone(), env("ANDROID_HOME"), env("ANDROID_SDK_ROOT"), Some(fallback)].into_iter().flatten() {
        if !candidate.is_absolute() || seen.contains(&candidate) {
            continue;
        }
        seen.push(candidate.clone());
        let Some(root) = realpath(&candidate) else { continue };
        if let Some(sdk) = sdk_at(root, options.windows) {
            if !sdk.images.is_empty() {
                return Some(sdk);
            }
            first.get_or_insert(sdk);
        }
    }
    first
}

/// `androidEmulatorArguments`.
pub fn emulator_arguments(avd: &str, console_port: u32, grpc_port: u32) -> Result<Vec<String>> {
    let name = avd.strip_prefix("codevalanche_").is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'));
    if !name
        || !(5554..=5682).contains(&console_port)
        || console_port % 2 == 1
        || !(1024..=65535).contains(&grpc_port)
        || grpc_port == console_port
        || grpc_port == console_port + 1
    {
        return Err(Failure::new("input"));
    }
    Ok(["-avd", avd, "-no-window", "-no-audio", "-no-snapshot", "-no-boot-anim", "-accel", "on", "-gpu", "auto", "-ports"]
        .iter()
        .map(|s| s.to_string())
        .chain([format!("{},{}", console_port, console_port + 1), "-grpc".into(), grpc_port.to_string(), "-grpc-use-token".into()])
        .collect())
}

/// `androidFreeBytes`: the free space of the nearest existing directory.
pub fn free_bytes(directory: &Path) -> Result<u64> {
    let mut target = std::path::absolute(directory).map_err(|_| Failure::new("space"))?;
    while !std::fs::metadata(&target).is_ok_and(|meta| meta.is_dir()) {
        match target.parent() {
            Some(parent) if parent != target => target = parent.to_path_buf(),
            _ => return Err(Failure::new("space")),
        }
    }
    available(&target)
}

#[cfg(unix)]
fn available(path: &Path) -> Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| Failure::Other)?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut stat) } != 0 {
        return Err(Failure::Other);
    }
    Ok(stat.f_bavail as u64 * stat.f_frsize as u64)
}
#[cfg(windows)]
fn available(path: &Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0;
    // SAFETY: the path is NUL-terminated and the output is a writable u64.
    let ok = unsafe {
        GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut())
    };
    (ok != 0).then_some(free).ok_or(Failure::Other)
}

#[cfg(not(any(unix, windows)))]
fn available(_: &Path) -> Result<u64> {
    Err(Failure::Other)
}

/// `assertAndroidSpace`.
pub fn assert_space(free: f64, required: f64) -> Result<()> {
    if !free.is_finite() || !required.is_finite() || free < required || required < 0.0 {
        return Err(Failure::new("space"));
    }
    Ok(())
}

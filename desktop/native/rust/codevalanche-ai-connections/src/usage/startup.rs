//! Generation-fenced startup recovery for the existing provider-usage lock.
use crate::{storage, Context};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

enum Observation {
    Dead,
    Live {
        fingerprint: Option<String>,
        started_ms: Option<i64>,
    },
    Unknown,
}
#[cfg(windows)]
fn observe(pid: u32) -> Observation {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, FILETIME},
        System::Threading::{
            GetProcessTimes, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    };
    // SYNCHRONIZE permits a non-blocking exit observation in addition to the birth stamp.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | 0x00100000, 0, pid) };
    if handle.is_null() {
        return if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
            Observation::Dead
        } else {
            Observation::Unknown
        };
    }
    struct Handle(windows_sys::Win32::Foundation::HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
    let handle = Handle(handle);
    let status = unsafe { WaitForSingleObject(handle.0, 0) };
    if status == 0 {
        return Observation::Dead;
    }
    if status != 258 {
        return Observation::Unknown;
    }
    let (mut created, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    if unsafe { GetProcessTimes(handle.0, &mut created, &mut exit, &mut kernel, &mut user) } == 0 {
        return Observation::Live {
            fingerprint: None,
            started_ms: None,
        };
    }
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    let dotnet = u128::from(ticks) + 504_911_232_000_000_000u128;
    Observation::Live {
        fingerprint: Some(format!(
            "{:x}",
            Sha256::digest(format!("win32:{pid}:{dotnet}").as_bytes())
        )),
        started_ms: Some((ticks / 10_000) as i64 - 11_644_473_600_000),
    }
}
#[cfg(target_os = "linux")]
fn observe(pid: u32) -> Observation {
    if pid > i32::MAX as u32 {
        return Observation::Unknown;
    }
    if unsafe { libc::kill(pid as i32, 0) } != 0 {
        return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            Observation::Dead
        } else {
            Observation::Unknown
        };
    }
    let fingerprint = (|| {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        let fields = stat
            .get(stat.rfind(')')? + 2..)?
            .split_whitespace()
            .collect::<Vec<_>>();
        let ticks = fields.get(19)?;
        Some(format!(
            "{:x}",
            Sha256::digest(format!("linux:{pid}:{}:{ticks}", boot.trim()).as_bytes())
        ))
    })();
    Observation::Live {
        fingerprint,
        started_ms: None,
    }
}
#[cfg(target_os = "macos")]
fn observe(pid: u32) -> Observation {
    use std::{process::Command, sync::atomic::AtomicBool, time::Duration};
    if pid > i32::MAX as u32 {
        return Observation::Unknown;
    }
    if unsafe { libc::kill(pid as i32, 0) } != 0 {
        return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            Observation::Dead
        } else {
            Observation::Unknown
        };
    }
    let mut command = Command::new("/bin/ps");
    command.args(["-o", "lstart=", "-p", &pid.to_string()]);
    let fingerprint = codevalanche_platform::bounded_probe::run(
        &mut command,
        Duration::from_secs(5),
        4096,
        &AtomicBool::new(false),
    )
    .ok()
    .filter(|output| output.success)
    .and_then(|output| String::from_utf8(output.stdout).ok())
    .map(|text| {
        format!(
            "{:x}",
            Sha256::digest(format!("darwin:{pid}:{}", text.trim()).as_bytes())
        )
    });
    Observation::Live {
        fingerprint,
        started_ms: None,
    }
}
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn observe(_: u32) -> Observation {
    Observation::Unknown
}

pub fn process_fingerprint(pid: u32) -> Option<String> {
    match observe(pid) {
        Observation::Live { fingerprint, .. } => fingerprint,
        _ => None,
    }
}
pub fn token_owner_alive(token: &str) -> bool {
    let fields = token.trim().split(':').collect::<Vec<_>>();
    let Some(pid) = fields
        .first()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|pid| *pid > 0 && *pid <= i32::MAX as u32)
    else {
        return true;
    };
    match observe(pid) {
        Observation::Dead => false,
        Observation::Unknown => true,
        Observation::Live {
            fingerprint,
            started_ms,
        } => {
            let Some(generation) = fields.get(3) else {
                return true;
            };
            if let Some(recorded) = generation
                .strip_prefix('s')
                .and_then(|value| value.parse::<i64>().ok())
                .filter(|value| *value > 0)
            {
                return started_ms.is_none_or(|observed| observed.abs_diff(recorded) <= 30_000);
            }
            if generation.len() == 64 && generation.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return fingerprint.is_none_or(|observed| observed == *generation);
            }
            true
        }
    }
}
struct RecoveryGuard {
    path: PathBuf,
    nonce: String,
}
impl Drop for RecoveryGuard {
    fn drop(&mut self) {
        if storage::read_json(&self.path.join("owner.json"))
            .ok()
            .flatten()
            .is_some_and(|owner| owner["nonce"] == self.nonce)
        {
            let _ = fs::remove_file(self.path.join("owner.json"));
            let _ = fs::remove_dir(&self.path);
        }
    }
}
fn recovery_lock(path: &Path, now_ms: i64) -> Option<RecoveryGuard> {
    let own = process_fingerprint(std::process::id())?;
    let nonce = uuid::Uuid::new_v4().to_string();
    let candidate = PathBuf::from(format!("{}.candidate.{nonce}", path.display()));
    fs::create_dir(&candidate).ok()?;
    let owner = json!({"format":"codevalanche-process-generation-lock/v1","pid":std::process::id(),"processStartFingerprint":own,"nonce":nonce,"createdAt":chrono::DateTime::from_timestamp_millis(now_ms).unwrap_or_default().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
    let result = (|| {
        storage::write_json_atomic(&candidate.join("owner.json"), &owner).ok()?;
        if codevalanche_fs_journal::atomic::move_entry(&candidate, path).is_err() {
            let current = storage::read_json(&path.join("owner.json"))
                .ok()
                .flatten()?;
            if current["format"] != "codevalanche-process-generation-lock/v1" {
                return None;
            }
            let pid = current["pid"]
                .as_u64()
                .and_then(|value| u32::try_from(value).ok())?;
            let recorded = current["processStartFingerprint"].as_str()?;
            if match observe(pid) {
                Observation::Dead => false,
                Observation::Unknown => true,
                Observation::Live { fingerprint, .. } => {
                    fingerprint.is_none_or(|value| value == recorded)
                }
            } {
                return None;
            }
            let quarantine = PathBuf::from(format!(
                "{}.stale.{}",
                path.display(),
                current["nonce"].as_str()?
            ));
            codevalanche_fs_journal::atomic::move_entry(path, &quarantine).ok()?;
            codevalanche_fs_journal::atomic::move_entry(&candidate, path).ok()?;
        }
        Some(RecoveryGuard {
            path: path.into(),
            nonce: nonce.clone(),
        })
    })();
    if result.is_none() {
        let _ = fs::remove_file(candidate.join("owner.json"));
        let _ = fs::remove_dir(&candidate);
    }
    result
}
pub fn prepare(ctx: &Context) -> bool {
    prepare_at(&super::store_path(ctx), ctx.now_ms)
}
pub fn prepare_environment(
    profile: &Path,
    app_root: &Path,
    env: &mut std::collections::BTreeMap<String, String>,
    now_ms: i64,
) -> bool {
    let path = env
        .get("CODEVALANCHE_DESKTOP_USAGE_STORE_PATH")
        .map(|value| crate::trim_ecma(value))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .map(|path| {
            if path.is_absolute() {
                path
            } else {
                app_root.join(path)
            }
        })
        .unwrap_or_else(|| profile.join("usage.json"));
    let healthy = prepare_at(&path, now_ms);
    if env
        .get("CODEVALANCHE_DESKTOP_USAGE_STORE_PATH")
        .is_some_and(|value| !crate::trim_ecma(value).is_empty())
    {
        env.insert(
            "CODEVALANCHE_DESKTOP_USAGE_STORE_PATH".into(),
            path.to_string_lossy().into_owned(),
        );
    }
    env.insert(
        "CODEVALANCHE_DESKTOP_USAGE_STARTUP_NATIVE".into(),
        "1".into(),
    );
    healthy
}
pub fn prepare_at(store_path: &Path, now_ms: i64) -> bool {
    let path = PathBuf::from(format!("{}.lock", store_path.display()));
    let initial = match storage::read_bytes(&path, 4096) {
        Ok(None) => return true,
        Ok(Some(bytes)) => bytes,
        Err(_) => return false,
    };
    let Some(identity) = crate::accounts::claude::fingerprint(&path) else {
        return false;
    };
    let recovery = PathBuf::from(format!("{}.recovery", path.display()));
    let Some(_guard) = recovery_lock(&recovery, now_ms) else {
        return false;
    };
    let current = match storage::read_bytes(&path, 4096) {
        Ok(None) => return true,
        Ok(Some(bytes)) => bytes,
        Err(_) => return false,
    };
    let Ok(token) = std::str::from_utf8(&current) else {
        return false;
    };
    if current != initial
        || token_owner_alive(token)
        || crate::accounts::claude::fingerprint(&path).as_deref() != Some(identity.as_str())
    {
        return false;
    }
    if storage::read_bytes(&path, 4096).ok().flatten().as_ref() != Some(&current) {
        return false;
    }
    fs::remove_file(path).is_ok()
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/limits/fn2-usage-startup.rs"
    ));
}

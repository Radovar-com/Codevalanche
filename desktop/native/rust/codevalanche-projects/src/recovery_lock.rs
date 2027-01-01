//! The existing Node file-lock protocol, shared with the temporary rollback owner.
use crate::{fs, ProjectsError, ProjectsResult};
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub struct Guard {
    path: PathBuf,
    token: String,
}
impl Drop for Guard {
    fn drop(&mut self) {
        if std::fs::read_to_string(&self.path)
            .ok()
            .is_some_and(|s| s.trim() == self.token)
        {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
fn owner_alive(token: &str) -> Option<bool> {
    let fields = token.split(':').collect::<Vec<_>>();
    let pid = fields.first()?.parse::<u32>().ok().filter(|p| *p > 0)?;
    match super::process_alive(pid) {
        Some(false) => return Some(false),
        None => return Some(true),
        Some(true) => (),
    }
    let generation = fields.get(3).copied().unwrap_or("");
    if let Some(raw) = generation.strip_prefix('s').filter(|s| {
        !s.is_empty()
            && s.len() <= 16
            && !s.starts_with('0')
            && s.bytes().all(|b| b.is_ascii_digit())
    }) {
        if let Ok(recorded) = raw.parse::<i64>() {
            if recorded <= 9_007_199_254_740_991 {
                return Some(
                    super::process::process_started_at_ms_for(pid)
                        .is_none_or(|actual| actual.abs_diff(recorded) <= 30_000),
                );
            }
        }
    }
    if generation.len() == 64
        && generation
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Some(super::process_fingerprint(pid).is_none_or(|actual| actual == generation));
    }
    Some(true)
}
fn plain_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if codevalanche_platform::paths::is_reparse(&metadata) {
        return false;
    }
    metadata.is_file() && !metadata.file_type().is_symlink()
}
fn stale_unknown(path: &Path) -> bool {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|time| SystemTime::now().duration_since(time).ok())
        .is_some_and(|age| age > Duration::from_secs(30))
}
/// A lock without a name in it whose owner is gone. The owner keeps the file open for writing
/// from the moment it creates it until its name is written, so an empty one that nobody has
/// open for writing was left by a process that ended in between: nothing to wait for.
/// This look refuses writers only: an owner that is done can still remove its lock meanwhile.
/// Elsewhere a file being written can still be opened, and the grace of `stale_unknown` decides.
#[cfg(windows)]
fn left_unnamed(path: &Path) -> bool {
    use std::{io::Read, os::windows::fs::OpenOptionsExt};
    const SHARE_READ: u32 = 1;
    const SHARE_DELETE: u32 = 4;
    let Ok(mut unwritten) = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(SHARE_READ | SHARE_DELETE)
        .open(path)
    else {
        return false;
    };
    matches!(unwritten.read(&mut [0; 1]), Ok(0))
}
#[cfg(not(windows))]
fn left_unnamed(_path: &Path) -> bool {
    false
}
fn abandoned(path: &Path) -> bool {
    left_unnamed(path) || stale_unknown(path)
}
fn remove_stale(path: &Path, token: &str) -> ProjectsResult<bool> {
    if !plain_file(path) {
        return Ok(false);
    }
    let previous = match std::fs::read_to_string(path) {
        Ok(s) => s.trim().to_owned(),
        Err(_) => return Ok(false),
    };
    let owner = owner_alive(&previous);
    if owner == Some(true) || (owner.is_none() && !abandoned(path)) {
        return Ok(false);
    }
    // Same name, owner token, stale-owner recovery and bounded nesting as Node.
    if path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .matches(".abandoned-")
        .count()
        >= 2
    {
        return Ok(false);
    }
    let digest = format!("{:x}", Sha256::digest(previous.as_bytes()));
    let mut claim = path.as_os_str().to_owned();
    claim.push(format!(".abandoned-{}", &digest[..16]));
    let claim = PathBuf::from(claim);
    let Some(_guard) = try_acquire(&claim, token)? else {
        return Ok(false);
    };
    if !plain_file(path)
        || !std::fs::read_to_string(path)
            .ok()
            .is_some_and(|s| s.trim() == previous)
    {
        return Ok(false);
    }
    if owner.is_none() && !abandoned(path) {
        return Ok(false);
    }
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(_) => Ok(false),
    }
}
fn try_acquire(path: &Path, token: &str) -> ProjectsResult<Option<Guard>> {
    for _ in 0..2 {
        match codevalanche_fs_journal::atomic::create_new_handle(path) {
            Ok(mut file) => {
                file.write_all(format!("{token}\n").as_bytes())?;
                file.sync_all()?;
                return Ok(Some(Guard {
                    path: path.into(),
                    token: token.into(),
                }));
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::PermissionDenied
                ) =>
            {
                if !remove_stale(path, token)? {
                    return Ok(None);
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(None)
}
pub fn acquire(path: &Path, code: &str) -> ProjectsResult<Guard> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
        fs::assert_physical_directory(parent)?
    }
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let generation = super::process_started_at_ms()
        .map(|s| format!("s{s}"))
        .unwrap_or_default();
    let token = format!(
        "{}:{millis}:{}:{generation}",
        std::process::id(),
        uuid::Uuid::new_v4()
    );
    let started = Instant::now();
    loop {
        if let Some(guard) = try_acquire(path, &token)? {
            return Ok(guard);
        }
        if started.elapsed() >= Duration::from_secs(2) {
            return Err(ProjectsError::new(
                409,
                code,
                format!("{code}:{}", path.display()),
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

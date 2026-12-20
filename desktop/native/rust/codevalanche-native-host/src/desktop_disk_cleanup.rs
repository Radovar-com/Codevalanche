//! Disk-cleanup domain. The server retains the shared scheduling/running latch
//! and verified remote feature authority; traversal and deletion run here.
use serde_json::{json, Value};
use std::fs;
#[cfg(unix)]
use std::fs::Metadata;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
#[path = "desktop_disk_cleanup_owned.rs"]
mod owned;
#[cfg(windows)]
#[path = "desktop_disk_cleanup_windows.rs"]
mod windows;
use owned::Kind;
const DAY: f64 = 86_400_000.0;
const MIN_IDLE: f64 = 600_000.0;
struct Category {
    id: &'static str,
    cap: u64,
    days: u32,
}
const CATEGORIES: &[Category] = &[
    Category {
        id: "logs",
        cap: 200 * 1024 * 1024,
        days: 30,
    },
    Category {
        id: "computerUseCaptures",
        cap: 1024 * 1024 * 1024,
        days: 14,
    },
    Category {
        id: "fsJournal",
        cap: 4 * 1024 * 1024 * 1024,
        days: 90,
    },
    Category {
        id: "crashDumps",
        cap: 500 * 1024 * 1024,
        days: 30,
    },
    Category {
        id: "temp",
        cap: 1024 * 1024 * 1024,
        days: 7,
    },
];
fn millis(time: std::io::Result<SystemTime>) -> f64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}
#[cfg(unix)]
fn identity(_path: &Path, meta: &Metadata) -> Option<(u64, u64, i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    if meta.nlink() != 1 || meta.ino() == 0 {
        return None;
    }
    Some((meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()))
}
use codevalanche_platform_core::file_held as held;
#[derive(Clone)]
struct File {
    kind: Kind,
    path: PathBuf,
    bytes: u64,
    mtime: f64,
    identity: (u64, u64, i64, i64),
}
// Probe only the four rotations from src-tauri/src/logging.rs. A suffix
// in a mixed folder is not proof of ownership. Cache producers reclaim
// identified entries separately from this legacy report.
const ROTATIONS: &[&str] = &["main.log.1", "main.log.2", "main.log.3", "main.log.4"];
fn inspect(path: PathBuf, kind: Kind) -> Option<File> {
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.permissions().readonly() {
        return None;
    }
    let id = identity(&path, &meta)?;
    let mtime = millis(meta.modified());
    if mtime == 0.0 {
        return None;
    }
    Some(File {
        path,
        kind,
        bytes: meta.len(),
        mtime,
        identity: id,
    })
}

fn inventory(dir: &Path) -> Vec<File> {
    ROTATIONS
        .iter()
        .filter_map(|name| inspect(dir.join(name), Kind::Rotation))
        .collect()
}
#[cfg(unix)]
fn pin(dir: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    if !dir.is_absolute()
        || dir
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    if !dir
        .ancestors()
        .all(|at| fs::symlink_metadata(at).is_ok_and(|m| m.is_dir()))
    {
        return None;
    }
    let meta = fs::symlink_metadata(dir).ok()?;
    Some((meta.dev(), meta.ino()))
}

#[cfg(unix)]
fn remove(file: &File) -> std::io::Result<()> {
    let dir = file
        .path
        .parent()
        .ok_or(std::io::ErrorKind::PermissionDenied)?;
    if pin(dir).is_none() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let open = owned::open_read(&file.path)?;
    let meta = open.metadata()?;
    if pin(dir).is_none()
        || identity(&file.path, &meta) != Some(file.identity)
        || open.try_lock().is_err()
        || !file.verified(&open)
        || !fs::symlink_metadata(&file.path)
            .is_ok_and(|m| m.is_file() && identity(&file.path, &m) == Some(file.identity))
    {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    fs::remove_file(&file.path)
}

#[cfg(unix)]
use owned::{dead, probe};
#[cfg(windows)]
use windows::{dead, identity, pin, probe, remove};
pub fn execute(request: &Value) -> Value {
    let root = Path::new(request.get("root").and_then(Value::as_str).unwrap_or(""));
    let started = request.get("nowMs").and_then(Value::as_f64).unwrap_or(0.0);
    let dry = request
        .get("dryRun")
        .and_then(Value::as_bool)
        .unwrap_or(true)
        || started <= 0.0;
    let clock = Instant::now();
    let mut reports = Vec::new();
    let mut truncated = false;
    for cat in CATEGORIES {
        // Retain every contributing ancestor until the last candidate is
        // handled. A redirected path cannot substitute another directory.
        let mut guards = Vec::new();
        #[cfg(unix)]
        let mut _lease = None;
        let mut files = Vec::new();
        let mut remaining_entries = 4096;
        for relative in owned::directories(cat.id) {
            if clock.elapsed().as_millis() > 20_000 {
                truncated = true;
                break;
            }
            let dir = root.join(relative);
            let Some(guard) = pin(&dir) else { continue };
            #[cfg(unix)]
            {
                if guards.contains(&guard) {
                    continue;
                }
                if cat.id == "computerUseCaptures" {
                    let Some(lease) = owned::idle_capture_lease(&dir) else {
                        continue;
                    };
                    _lease = lease;
                }
            }
            guards.push(guard);
            if cat.id == "logs" {
                files = inventory(&dir);
            } else {
                owned::collect(
                    &dir,
                    cat.id,
                    &clock,
                    &mut remaining_entries,
                    &mut truncated,
                    &mut files,
                );
            }
        }
        files.sort_unstable_by(|a, b| {
            a.mtime
                .total_cmp(&b.mtime)
                .then_with(|| a.path.cmp(&b.path))
        });
        let before = files
            .iter()
            .fold(0u64, |sum, f| sum.saturating_add(f.bytes));
        let mut remaining = before;
        let mut removed = 0;
        let mut removed_bytes = 0;
        let mut in_use = 0;
        let mut changed_recent = 0;
        let mut failed = 0;
        let min_idle = if cat.id == "logs" { MIN_IDLE } else { DAY };
        for file in &files {
            if clock.elapsed().as_millis() > 20_000 {
                truncated = true;
                break;
            }
            let age = started - file.mtime;
            if age < min_idle {
                continue;
            }
            if age <= cat.days as f64 * DAY && remaining <= cat.cap {
                break;
            }
            if dry {
                remaining = remaining.saturating_sub(file.bytes);
                removed += 1;
                removed_bytes += file.bytes;
                continue;
            }
            match fs::symlink_metadata(&file.path) {
                Ok(current)
                    if current.is_file()
                        && identity(&file.path, &current) == Some(file.identity)
                        && current.len() == file.bytes
                        && millis(current.modified()) == file.mtime =>
                {
                    match remove(file) {
                        Ok(()) => {
                            remaining = remaining.saturating_sub(file.bytes);
                            removed += 1;
                            removed_bytes += file.bytes;
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            remaining = remaining.saturating_sub(file.bytes);
                        }
                        Err(error) if held(&error) => {
                            in_use += 1;
                        }
                        Err(_) => {
                            failed += 1;
                        }
                    }
                }
                Ok(current) => {
                    if started - millis(current.modified()) < min_idle {
                        changed_recent += 1;
                    } else {
                        in_use += 1;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    remaining = remaining.saturating_sub(file.bytes);
                }
                Err(error) if held(&error) => {
                    in_use += 1;
                }
                Err(_) => {
                    failed += 1;
                }
            }
        }
        let recent = changed_recent
            + files
                .iter()
                .filter(|file| started - file.mtime < min_idle)
                .count();
        reports.push(json!({"id":cat.id,"maxBytes":cat.cap,"maxAgeDays":cat.days,"bytesBefore":before,"bytesAfter":remaining,"files":files.len(),"removedFiles":removed,"removedBytes":removed_bytes,"keptRecent":recent,"keptInUse":in_use,"failed":failed}));
    }
    json!({"ranAtMs":started,"durationMs":clock.elapsed().as_millis() as u64,"dryRun":dry,"truncated":truncated,"categories":reports})
}
#[cfg(test)]
#[path = "desktop_disk_cleanup_tests.rs"]
mod disk_budget;

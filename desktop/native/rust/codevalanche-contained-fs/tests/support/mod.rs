// Shared by several integration-test binaries; each uses a subset.
#![allow(dead_code)]

//! Test fixtures. Everything lives under the OS temp directory; nothing is written
//! into the repository.
//!
//! Deletion safety: `remove_tree` NEVER descends into a reparse point. A junction is
//! removed with `remove_dir`, which unlinks the junction itself and leaves the target
//! untouched — recursive deletion through a junction destroys the TARGET on Windows,
//! and this repository is full of junctions.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static UNIQUE: AtomicU64 = AtomicU64::new(0);

pub struct Sandbox {
    base: PathBuf,
    pub root: PathBuf,
    pub outside: PathBuf,
}

impl Sandbox {
    pub fn new(label: &str) -> Sandbox {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default();
        let sequence = UNIQUE.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!(
            "codevalanche-contained-fs-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let root = base.join("granted-root");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).expect("create granted root");
        std::fs::create_dir_all(&outside).expect("create outside dir");
        std::fs::write(outside.join("loot.txt"), b"ORIGINAL-OUTSIDE-CONTENT")
            .expect("seed outside file");
        Sandbox {
            base,
            root,
            outside,
        }
    }

    pub fn outside_loot(&self) -> PathBuf {
        self.outside.join("loot.txt")
    }

    pub fn loot_is_pristine(&self) -> bool {
        match std::fs::read(self.outside_loot()) {
            Ok(bytes) => bytes.as_slice() == b"ORIGINAL-OUTSIDE-CONTENT",
            Err(_) => false,
        }
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        remove_tree(&self.base);
    }
}

#[cfg(windows)]
fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

/// Depth-first removal that stops at reparse points.
pub fn remove_tree(path: &Path) {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return;
    };
    if is_reparse(&metadata) {
        // Unlink the link itself. `remove_dir` on a junction/dir-symlink removes the
        // reparse point; the target keeps its contents. NOTE: `metadata.is_dir()` is
        // FALSE for a reparse point on Windows, so the kind cannot be used to choose
        // the call — try the directory form first and fall back to the file form.
        if std::fs::remove_dir(path).is_err() {
            let _ = std::fs::remove_file(path);
        }
        return;
    }
    if metadata.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                remove_tree(&entry.path());
            }
        }
        let _ = std::fs::remove_dir(path);
    } else {
        let _ = std::fs::remove_file(path);
    }
}

/// Create a Windows directory junction. Uses `cmd /C mklink /J`, which needs no
/// elevation. Returns false when the platform cannot make one.
#[cfg(windows)]
pub fn make_junction(link: &Path, target: &Path) -> bool {
    let status = std::process::Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(link)
        .arg(target)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    matches!(status, Ok(status) if status.success()) && link.exists()
}

#[cfg(not(windows))]
pub fn make_junction(link: &Path, target: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

/// Create a hard link. A hard link is NOT a reparse point: it is a second directory
/// entry for the same file data, so `canonicalize` reports the link's own path and a
/// reparse-point walk sees nothing unusual.
#[cfg(windows)]
pub fn make_hard_link(link: &Path, target: &Path) -> bool {
    let status = std::process::Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/H")
        .arg(link)
        .arg(target)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    matches!(status, Ok(status) if status.success()) && link.exists()
}

#[cfg(not(windows))]
pub fn make_hard_link(link: &Path, target: &Path) -> bool {
    std::fs::hard_link(target, link).is_ok()
}

#[cfg(windows)]
pub fn make_dir_symlink(link: &Path, target: &Path) -> bool {
    std::os::windows::fs::symlink_dir(target, link).is_ok()
}

#[cfg(not(windows))]
pub fn make_dir_symlink(link: &Path, target: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(windows)]
pub fn make_file_symlink(link: &Path, target: &Path) -> bool {
    std::os::windows::fs::symlink_file(target, link).is_ok()
}

#[cfg(not(windows))]
pub fn make_file_symlink(link: &Path, target: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

//! Path and directory helpers shared by the Codex release update and the operation guard.

use super::*;

pub(super) fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn has_only_normal_path_components(path: &Path) -> bool {
    path.components().all(|component| {
        matches!(
            component,
            std::path::Component::Prefix(_)
                | std::path::Component::RootDir
                | std::path::Component::Normal(_)
        )
    })
}

/// A new directory with a random name under `parent`, never an existing one.
pub(super) fn create_random_directory(parent: &Path, prefix: &str) -> Result<PathBuf, String> {
    let failed = || "cli_update_package_preservation_failed".to_string();
    let random = SystemRandom::new();
    for _ in 0..16 {
        let mut suffix = [0u8; 16];
        random.fill(&mut suffix).map_err(|_| failed())?;
        let mut hex = String::with_capacity(suffix.len() * 2);
        for byte in suffix {
            use std::fmt::Write as _;
            let _ = write!(hex, "{byte:02x}");
        }
        let path = parent.join(format!("{prefix}{hex}"));
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(failed()),
        }
    }
    Err(failed())
}

/// `path` is a real directory (created when missing), never a link or a reparse point.
pub(super) fn ensure_plain_directory(path: &Path) -> Result<(), String> {
    let invalid = || "cli_update_package_preservation_failed".to_string();
    let plain = |metadata: &fs::Metadata| {
        metadata.is_dir() && !metadata.file_type().is_symlink() && !metadata_is_reparse_point(metadata)
    };
    match fs::symlink_metadata(path) {
        Ok(metadata) if plain(&metadata) => Ok(()),
        Ok(_) => Err(invalid()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path).map_err(|_| invalid())?;
            let created = fs::symlink_metadata(path).map_err(|_| invalid())?;
            if plain(&created) {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        Err(_) => Err(invalid()),
    }
}

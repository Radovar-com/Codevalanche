//! `hardenProfileDirectories` on Linux: the profile root and every directory
//! directly under it become owner-only (`0700`). The Windows sweep removes a
//! Windows local group from the ACL; here the same guarantee is the POSIX mode,
//! and a root at `0700` already keeps every other account out of anything
//! below it. Symlinks are never followed and nothing is ever loosened.
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::Instant;

const OWNER_ONLY: u32 = 0o700;

fn make_private(path: &Path) -> Result<&'static str, &'static str> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "metadata_unreadable")?;
    if !metadata.file_type().is_dir() {
        return Err("not_a_directory");
    }
    if metadata.permissions().mode() & 0o077 == 0 {
        return Ok("alreadyPrivate");
    }
    let mode = (metadata.permissions().mode() & 0o7700) | OWNER_ONLY;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|_| "chmod_failed")?;
    let proven = fs::symlink_metadata(path)
        .map(|after| after.permissions().mode() & 0o077 == 0)
        .unwrap_or(false);
    if proven { Ok("hardened") } else { Err("not_proven") }
}

/// The report has the Windows sweep's shape: `directories`, `allPrivate`.
pub fn harden(user_data: &Path) -> Value {
    let started = Instant::now();
    let mut all_private = true;
    let mut directories = Vec::new();
    let mut record = |name: String, outcome: Result<&'static str, &'static str>| match outcome {
        Ok(state) => directories.push(json!({ "name": name, "outcome": state })),
        Err(error) => {
            all_private = false;
            directories.push(json!({ "name": name, "outcome": "failed", "error": error }));
        }
    };
    record(".".into(), make_private(user_data));
    let mut children: Vec<_> = fs::read_dir(user_data)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    children.sort();
    for name in children {
        let outcome = make_private(&user_data.join(&name));
        record(name, outcome);
    }
    json!({
        "directories": directories,
        "allPrivate": all_private,
        "elapsedMs": u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_and_children_become_owner_only_and_symlinks_are_left_alone() {
        let root = std::env::temp_dir().join(format!("cv-profile-mode-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("logs")).unwrap();
        fs::create_dir_all(root.join("auth")).unwrap();
        let outside = root.with_extension("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::set_permissions(&outside, fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        for dir in [&root, &root.join("logs")] {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::set_permissions(root.join("auth"), fs::Permissions::from_mode(0o700)).unwrap();
        let report = harden(&root);
        assert_eq!(report["allPrivate"], Value::Bool(true));
        for dir in [&root, &root.join("logs"), &root.join("auth")] {
            assert_eq!(fs::metadata(dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        assert_eq!(fs::metadata(&outside).unwrap().permissions().mode() & 0o777, 0o755);
        let again = harden(&root);
        assert!(again["directories"].as_array().unwrap().iter().all(|d| d["outcome"] == "alreadyPrivate"));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}

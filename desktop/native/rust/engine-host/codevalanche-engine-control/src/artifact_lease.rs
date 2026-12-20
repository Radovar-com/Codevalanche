//! The existing registry lock protocol, shared by registry and launch adapters.
use codevalanche_sha256::{to_hex, Sha256};
use std::fs::{self, File};
use std::io;
use std::path::Path;

/// A held registry or model lock, released when dropped.
/// It deliberately exposes no `File` (no Deref, no try_clone): a copied
/// descriptor would keep the lock after this value is dropped.
#[derive(Debug)]
pub struct LockLease(File);

impl Drop for LockLease {
    fn drop(&mut self) {
        // A child forked by another thread (the engine launch, an agent CLI)
        // holds a copy of this descriptor until it execs; closing ours alone
        // would leave the lock held by that copy. Unlock explicitly.
        let _ = self.0.unlock();
    }
}

fn lock_file(store_root: &Path, name: &str, shared: bool) -> io::Result<LockLease> {
    let directory = store_root.join(".locks");
    fs::create_dir_all(&directory)?;
    let file = codevalanche_fs_journal::atomic::open_lock_file(&directory.join(name))?;
    let locked = if shared {
        file.try_lock_shared()
    } else {
        file.try_lock()
    };
    locked.map_err(|error| match error {
        fs::TryLockError::WouldBlock => io::Error::new(
            io::ErrorKind::WouldBlock,
            "The model or registry is in use; retry after its current operation finishes.",
        ),
        fs::TryLockError::Error(error) => error,
    })?;
    Ok(LockLease(file))
}
pub fn lock_registry_writer(store_root: &Path) -> io::Result<LockLease> {
    lock_file(store_root, "registry-writer.lock", false)
}
fn model_lock_name(artifact: &Path) -> io::Result<String> {
    let parent = artifact.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Model artifact has no parent directory.",
        )
    })?;
    let parent = parent
        .canonicalize()
        .unwrap_or_else(|_| parent.to_path_buf());
    let key = parent.to_string_lossy().to_string();
    #[cfg(windows)]
    let key = key.to_lowercase();
    let mut hash = Sha256::new();
    hash.update(key.as_bytes());
    Ok(format!("model-{}.lock", to_hex(&hash.finalize())))
}

pub fn lock_model_artifact(store_root: &Path, artifact: &Path, shared: bool) -> io::Result<LockLease> {
    let name = model_lock_name(artifact)?;
    lock_file(store_root, &name, shared)
}

/// Remove the `.locks/model-<hash>.lock` file for a removed model if nobody holds it.
pub fn remove_model_lock(store_root: &Path, artifact: &Path) {
    let Ok(name) = model_lock_name(artifact) else {
        return;
    };
    let path = store_root.join(".locks").join(name);
    try_remove_unheld_lock(&path);
}

/// Sweep `.locks/model-*.lock` files and remove every stale lock file that no
/// process currently holds. Held locks (shared or exclusive) are untouched.
pub fn prune_unused_model_locks(store_root: &Path) -> usize {
    let dir = store_root.join(".locks");
    let Ok(entries) = fs::read_dir(&dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("model-") || !name.ends_with(".lock") {
            continue;
        }
        if try_remove_unheld_lock(&entry.path()) {
            removed += 1;
        }
    }
    removed
}

fn try_remove_unheld_lock(path: &Path) -> bool {
    let Ok(file) = codevalanche_fs_journal::atomic::open_existing_for_write(path) else {
        return false;
    };
    if file.try_lock().is_err() {
        return false;
    }
    let _ = file.unlock();
    drop(file);
    fs::remove_file(path).is_ok()
}

/// Windows denies concurrent mutation/replacement while readers retain this
/// handle. Other platforms refuse this Windows-qualified admission boundary.
#[cfg(windows)]
pub fn open_immutable_read(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).share_mode(1).open(path)
}
#[cfg(not(windows))]
pub fn open_immutable_read(_: &Path) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "immutable Windows read lease unavailable",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A child forked by another thread holds a copy of every descriptor until
    /// it execs. Such a copy must not keep a released registry or model lock,
    /// or the next start or removal is refused as busy.
    #[test]
    fn z9_p18_a_copied_lease_descriptor_does_not_keep_the_model_locked() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-lease-copy-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
        ));
        let first = lock_registry_writer(&root).expect("first lease");
        let inherited = first.0.try_clone().expect("copied descriptor");
        drop(first);
        assert!(
            lock_registry_writer(&root).is_ok(),
            "a copied descriptor must not extend the lease"
        );
        drop(inherited);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prune_unused_model_locks_removes_released_locks_and_keeps_held_locks() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-lease-prune-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
        ));
        let model_a = root.join("model-a").join("a.gguf");
        let model_b = root.join("model-b").join("b.gguf");
        fs::create_dir_all(model_a.parent().unwrap()).unwrap();
        fs::create_dir_all(model_b.parent().unwrap()).unwrap();

        let held = lock_model_artifact(&root, &model_a, true).expect("lock a");
        let released = lock_model_artifact(&root, &model_b, false).expect("lock b");
        drop(released);

        let pruned = prune_unused_model_locks(&root);
        assert_eq!(pruned, 1, "exactly the unheld model lock must be pruned");
        let lock_dir = root.join(".locks");
        let remaining: Vec<_> = fs::read_dir(&lock_dir)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(remaining.len(), 1, "held lock must survive pruning");

        drop(held);
        let pruned_after = prune_unused_model_locks(&root);
        assert_eq!(pruned_after, 1, "released lock is pruned on next sweep");
        let _ = fs::remove_dir_all(&root);
    }
}

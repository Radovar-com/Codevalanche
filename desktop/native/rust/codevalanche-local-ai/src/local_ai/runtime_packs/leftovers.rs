//! What an unfinished install left, and whether an archive is whole.
use super::*;

pub(crate) fn discard_owned_tree(root: &Path, work: &Path) -> bool {
    if !root.is_absolute()
        || !work.is_absolute()
        || root == work
        || !root.starts_with(work)
        || super::guard_store_tree(root, 0).is_err()
    {
        return false;
    }
    match fs::remove_dir_all(root) {
        Ok(()) => true,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// What installs of `id` that the app never finished left in the work folder: a
/// whole extracted pack each time. Only the partial download `resumable` stays.
/// The caller holds the flight of `id`, so none of it is in progress.
pub(super) fn discard_unfinished_work(work: &Path, id: &str, resumable: &str) {
    let named = |folder: &Path| -> Vec<(String, PathBuf)> {
        let entries = fs::read_dir(folder).into_iter().flatten().flatten();
        entries.map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry.path())).collect()
    };
    let extracts = work.join("runtime-pack-extract");
    for (name, path) in named(&extracts) {
        // Earlier builds extracted straight into a folder named by a UUID.
        if name == id || uuid::Uuid::parse_str(&name).is_ok() {
            discard_owned_tree(&path, work);
        }
    }
    for (name, path) in named(work) {
        if id == CODEX_PACK && name.starts_with("canary-") {
            discard_owned_tree(&path, work);
        }
    }
    let staging = work.join("runtime-pack-downloads").join(id).join("staging");
    for (name, path) in named(&staging) {
        if name.contains(".part") && name != resumable && super::guard_store_tree(&path, 0).is_ok() {
            let _ = fs::remove_file(path);
        }
    }
}

pub(super) fn verify_archive_bytes(destination: &Path, size: u64, sha256: &str, sha512: &str) -> bool {
    use std::io::Read;
    let Ok(mut file) = fs::File::open(destination) else {
        return false;
    };
    let Ok(before) = file.metadata() else {
        return false;
    };
    if before.len() != size {
        return false;
    }
    let mut sha_256 = Sha256::new();
    let mut sha_512 = Sha512::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let Ok(n) = file.read(&mut buffer) else {
            return false;
        };
        if n == 0 {
            break;
        }
        sha_256.update(&buffer[..n]);
        sha_512.update(&buffer[..n]);
    }
    let Ok(after) = file.metadata() else {
        return false;
    };
    before.len() == after.len()
        && before.modified().ok() == after.modified().ok()
        && format!("{:x}", sha_256.finalize()) == sha256
        && base64::engine::general_purpose::STANDARD.encode(sha_512.finalize()) == sha512
}

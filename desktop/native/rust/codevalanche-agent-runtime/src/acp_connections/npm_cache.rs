//! npm downloads into a fresh per-install cache. The launch record refers only
//! to node_modules; no later install or offline run reuses this content store.
//! Never sweep old installation directories, package files, or a shared cache.
use super::{cache_file, hex};
use sha2::{Digest, Sha512};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

pub(crate) struct InstallCache {
    cache: PathBuf,
    _held: Vec<File>,
}

impl InstallCache {
    pub(crate) fn claim(root: &Path, install: &Path) -> Option<Self> {
        if !cache_file::SUPPORTED {
            return None;
        }
        if root.file_name()? != "acp-installs"
            || install.parent()? != fs::canonicalize(root).ok()?
        {
            return None;
        }
        let cache = install.join("cache");
        let mut held = cache_file::pin(root)?;
        held.push(cache_file::pin_one(install)?);
        held.push(cache_file::pin_one(&cache)?);
        if fs::read_dir(&cache).ok()?.next().is_some() {
            return None;
        }
        Some(Self { cache, _held: held })
    }

    pub(crate) fn retire(self) {
        let path = self.cache.join("_cacache/content-v2/sha512");
        let Some(_held) = cache_file::pin(&path) else {
            return;
        };
        // One non-recursive pass, during installation only. Unrecognised or
        // blocked entries are left alone, including every other npm namespace.
        let mut files_left = 8192;
        let mut bytes_left = 2 * 1024 * 1024 * 1024u64;
        let mut buffer = vec![0; 128 * 1024];
        for (first, dir, _first_guard) in shards(&path) {
            for (second, leaf, _second_guard) in shards(&dir) {
                let Ok(files) = fs::read_dir(&leaf) else {
                    continue;
                };
                for file in files.flatten() {
                    if files_left == 0 || bytes_left == 0 {
                        return;
                    }
                    files_left -= 1;
                    let Some(name) = file.file_name().into_string().ok().filter(|n| hex(n, 124))
                    else {
                        continue;
                    };
                    let key = format!("{first}{second}{name}");
                    cache_file::discard(&file.path(), |source, meta| {
                        if meta.len() > bytes_left {
                            return false;
                        }
                        bytes_left -= meta.len();
                        let mut hash = Sha512::new();
                        loop {
                            let Ok(n) = source.read(&mut buffer) else {
                                return false;
                            };
                            if n == 0 {
                                break;
                            }
                            hash.update(&buffer[..n]);
                        }
                        format!("{:x}", hash.finalize()) == key
                    });
                }
            }
        }
    }
}

fn shards(parent: &Path) -> impl Iterator<Item = (String, PathBuf, File)> {
    fs::read_dir(parent)
        .into_iter()
        .flatten()
        .take(256)
        .filter_map(|entry| {
            let dir = entry.ok()?;
            let name = dir.file_name().into_string().ok()?;
            if !hex(&name, 2) {
                return None;
            }
            Some((name, dir.path(), cache_file::pin_one(&dir.path())?))
        })
}

#[test]
fn disk_budget_content_keys_require_exact_lowercase_hex() {
    for size in [2, 124] {
        assert!(hex(&"0f".repeat(size / 2), size));
        for other in [size - 1, size + 1] {
            assert!(!hex(&"1".repeat(other), size));
        }
        for last in ['F', 'g', '/', '\n'] {
            assert!(!hex(&format!("{}{last}", "a".repeat(size - 1)), size));
        }
    }
}

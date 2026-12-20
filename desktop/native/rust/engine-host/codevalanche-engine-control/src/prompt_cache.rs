//! Private, bounded persistence for llama.cpp slot snapshots.
//!
//! This module owns files only. Request/slot serialization lives at the
//! Responses boundary and is added separately, so storage cannot accidentally
//! become an authorization or scheduling authority.
//!
//! The path checks below prove that a path was plain when inspected; they do
//! not claim handle-based ancestor custody across check/use. Integration stays
//! dormant until the P1 ownership boundary supplies that stronger guarantee.

use codevalanche_sha256::{to_hex, Sha256};
use serde::{Deserialize, Serialize};
use codevalanche_fs_journal::atomic;
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};

const INDEX_FORMAT: &str = "codevalanche.prompt_cache_index.v1";
const INDEX_NAME: &str = "index.json";
const INDEX_PENDING_NAME: &str = "index.pending";
const INDEX_STAGE_PREFIX: &str = ".index-pending-";
const MAX_INDEX_BYTES: usize = 64 * 1024;
const MAX_INDEX_ENTRIES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PromptCacheLimits {
    pub max_entries: u32,
    pub file_upper_bound_bytes: u64,
    pub total_upper_bound_bytes: u64,
}

#[derive(Debug)]
pub(crate) struct PromptCacheStorage {
    root: PathBuf,
    namespace: String,
    limits: PromptCacheLimits,
    index: CacheIndex,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PromptCacheStorageError {
    InvalidIdentity,
    UnsafePath,
    Acl,
    Io,
    Oversize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CacheIndex {
    format: String,
    namespace: String,
    entries: Vec<CacheEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CacheEntry {
    affinity: String,
    filename: String,
    size_bytes: u64,
    sha256: String,
    last_used_ms: u64,
}

impl PromptCacheStorage {
    #[allow(dead_code)]
    pub(crate) fn prepare(
        root: &Path,
        namespace: &str,
        limits: PromptCacheLimits,
    ) -> Result<Self, PromptCacheStorageError> {
        Self::prepare_with_hardener(root, namespace, limits, harden_cache_acl)
    }

    fn prepare_with_hardener(
        root: &Path,
        namespace: &str,
        limits: PromptCacheLimits,
        harden: impl FnOnce(&Path) -> std::io::Result<()>,
    ) -> Result<Self, PromptCacheStorageError> {
        if !root.is_absolute()
            || !is_hex(namespace, 64)
            || !(2..=64).contains(&limits.max_entries)
            || limits.file_upper_bound_bytes == 0
            || limits.total_upper_bound_bytes < limits.file_upper_bound_bytes
        {
            return Err(PromptCacheStorageError::InvalidIdentity);
        }
        fs::create_dir_all(root).map_err(|_| PromptCacheStorageError::Io)?;
        require_plain_directory(root)?;
        harden(root).map_err(|_| PromptCacheStorageError::Acl)?;

        let loaded = read_index(root)?;
        let mut index = match loaded {
            Some(index)
                if index.format == INDEX_FORMAT
                    && index.namespace == namespace
                    && index.entries.iter().all(valid_index_entry_shape) =>
            {
                index
            }
            Some(_) => {
                clear_owned_files(root)?;
                empty_index(namespace)
            }
            None => empty_index(namespace),
        };
        cleanup_ineligible_files(root, &mut index, limits)?;
        write_index(root, &index)?;
        Ok(Self {
            root: root.to_path_buf(),
            namespace: namespace.to_string(),
            limits,
            index,
        })
    }

    fn pending_path(
        &self,
        affinity: &str,
        publication: &str,
    ) -> Result<PathBuf, PromptCacheStorageError> {
        if !is_hex(affinity, 64) || !is_hex(publication, 32) {
            return Err(PromptCacheStorageError::InvalidIdentity);
        }
        Ok(self.root.join(format!("{affinity}.{publication}.pending")))
    }

    pub(crate) fn reserve_pending(
        &mut self,
        affinity: &str,
        publication: &str,
    ) -> Result<PathBuf, PromptCacheStorageError> {
        let pending = self.pending_path(affinity, publication)?;
        if fs::symlink_metadata(&pending).is_ok() {
            return Err(PromptCacheStorageError::UnsafePath);
        }
        let mut retained = self.index.entries.clone();
        retained.sort_by(|left, right| {
            left.affinity
                .eq(affinity)
                .cmp(&right.affinity.eq(affinity))
                .then_with(|| right.last_used_ms.cmp(&left.last_used_ms))
                .then_with(|| left.affinity.cmp(&right.affinity))
        });
        while retained
            .iter()
            .try_fold(self.limits.file_upper_bound_bytes, |total, entry| {
                total.checked_add(entry.size_bytes)
            })
            .is_none_or(|total| total > self.limits.total_upper_bound_bytes)
        {
            let Some(position) = retained
                .iter()
                .rposition(|entry| entry.affinity != affinity)
            else {
                return Err(PromptCacheStorageError::Oversize);
            };
            retained.remove(position);
        }
        if retained.len() + usize::from(!retained.iter().any(|entry| entry.affinity == affinity))
            > self.limits.max_entries as usize
        {
            let Some(position) = retained
                .iter()
                .rposition(|entry| entry.affinity != affinity)
            else {
                return Err(PromptCacheStorageError::Oversize);
            };
            retained.remove(position);
        }
        if retained.len() != self.index.entries.len() {
            let next = CacheIndex {
                format: INDEX_FORMAT.to_string(),
                namespace: self.namespace.clone(),
                entries: retained,
            };
            write_index(&self.root, &next)?;
            self.index = next;
            cleanup_unreferenced_files(&self.root, &self.index)?;
        }
        Ok(pending)
    }

    pub(crate) fn publish_pending(
        &mut self,
        affinity: &str,
        publication: &str,
        last_used_ms: u64,
    ) -> Result<String, PromptCacheStorageError> {
        self.publish_pending_with_cleanup(
            affinity,
            publication,
            last_used_ms,
            cleanup_unreferenced_files,
        )
    }

    fn publish_pending_with_cleanup(
        &mut self,
        affinity: &str,
        publication: &str,
        last_used_ms: u64,
        cleanup: impl FnOnce(&Path, &CacheIndex) -> Result<(), PromptCacheStorageError>,
    ) -> Result<String, PromptCacheStorageError> {
        let pending = self.pending_path(affinity, publication)?;
        let metadata = plain_file_metadata(&pending)?;
        if metadata.len() > self.limits.file_upper_bound_bytes {
            let _ = fs::remove_file(&pending);
            return Err(PromptCacheStorageError::Oversize);
        }
        atomic::open_existing_for_write(&pending)
            .and_then(|file| file.sync_all())
            .map_err(|_| PromptCacheStorageError::Io)?;
        let sha256 = sha256_file(&pending, self.limits.file_upper_bound_bytes)?;
        let filename = format!("{affinity}.{publication}.slot");
        let final_path = self.root.join(&filename);
        if fs::symlink_metadata(&final_path).is_ok() {
            return Err(PromptCacheStorageError::UnsafePath);
        }
        atomic::move_entry(&pending, &final_path).map_err(|_| PromptCacheStorageError::Io)?;
        let size_bytes = plain_file_metadata(&final_path)?.len();

        let mut candidates: Vec<CacheEntry> = self
            .index
            .entries
            .iter()
            .filter(|entry| entry.affinity != affinity)
            .cloned()
            .collect();
        candidates.push(CacheEntry {
            affinity: affinity.to_string(),
            filename: filename.clone(),
            size_bytes,
            sha256,
            last_used_ms,
        });
        candidates.sort_by(|left, right| {
            let left_new = left.filename == filename;
            let right_new = right.filename == filename;
            right_new
                .cmp(&left_new)
                .then_with(|| right.last_used_ms.cmp(&left.last_used_ms))
                .then_with(|| left.affinity.cmp(&right.affinity))
        });
        let mut retained = Vec::new();
        let mut total = 0u64;
        for entry in candidates {
            let fits = retained.len() < self.limits.max_entries as usize
                && total
                    .checked_add(entry.size_bytes)
                    .is_some_and(|next| next <= self.limits.total_upper_bound_bytes);
            if fits {
                total += entry.size_bytes;
                retained.push(entry);
            }
        }
        if !retained.iter().any(|entry| entry.filename == filename) {
            let _ = fs::remove_file(&final_path);
            return Err(PromptCacheStorageError::Oversize);
        }
        let next = CacheIndex {
            format: INDEX_FORMAT.to_string(),
            namespace: self.namespace.clone(),
            entries: retained,
        };
        write_index(&self.root, &next)?;
        self.index = next;
        cleanup(&self.root, &self.index)?;
        Ok(filename)
    }

    pub(crate) fn restore_filename(&self, affinity: &str) -> Option<String> {
        if !is_hex(affinity, 64) {
            return None;
        }
        let entry = self
            .index
            .entries
            .iter()
            .find(|entry| entry.affinity == affinity)?;
        let path = self.root.join(&entry.filename);
        let metadata = plain_file_metadata(&path).ok()?;
        (metadata.len() == entry.size_bytes
            && metadata.len() <= self.limits.file_upper_bound_bytes
            && sha256_file(&path, self.limits.file_upper_bound_bytes)
                .ok()
                .as_deref()
                == Some(entry.sha256.as_str()))
        .then(|| entry.filename.clone())
    }
}

fn empty_index(namespace: &str) -> CacheIndex {
    CacheIndex {
        format: INDEX_FORMAT.to_string(),
        namespace: namespace.to_string(),
        entries: Vec::new(),
    }
}

fn valid_index_entry_shape(entry: &CacheEntry) -> bool {
    is_hex(&entry.affinity, 64)
        && is_hex(&entry.sha256, 64)
        && entry.size_bytes > 0
        && parse_owned_filename(&entry.filename).is_some_and(|(affinity, _, extension)| {
            affinity == entry.affinity && extension == "slot"
        })
}

fn read_index(root: &Path) -> Result<Option<CacheIndex>, PromptCacheStorageError> {
    let path = root.join(INDEX_NAME);
    match fs::symlink_metadata(&path) {
        Ok(_) => {
            let metadata = plain_file_metadata(&path)?;
            if metadata.len() > MAX_INDEX_BYTES as u64 {
                return Ok(Some(empty_index("")));
            }
            let mut bytes = Vec::with_capacity(metadata.len() as usize);
            OpenOptions::new()
                .read(true)
                .open(&path)
                .and_then(|file| {
                    file.take(MAX_INDEX_BYTES as u64 + 1)
                        .read_to_end(&mut bytes)
                })
                .map_err(|_| PromptCacheStorageError::Io)?;
            if bytes.len() > MAX_INDEX_BYTES {
                return Ok(Some(empty_index("")));
            }
            Ok(Some(
                serde_json::from_slice::<CacheIndex>(&bytes)
                    .ok()
                    .filter(|index| index.entries.len() <= MAX_INDEX_ENTRIES)
                    .unwrap_or_else(|| empty_index("")),
            ))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(PromptCacheStorageError::Io),
    }
}

fn cleanup_ineligible_files(
    root: &Path,
    index: &mut CacheIndex,
    limits: PromptCacheLimits,
) -> Result<(), PromptCacheStorageError> {
    let mut eligible = Vec::new();
    for entry in &index.entries {
        let path = root.join(&entry.filename);
        let valid = plain_file_metadata(&path).is_ok_and(|metadata| {
            metadata.len() == entry.size_bytes
                && metadata.len() <= limits.file_upper_bound_bytes
                && sha256_file(&path, limits.file_upper_bound_bytes)
                    .ok()
                    .as_deref()
                    == Some(entry.sha256.as_str())
        });
        if valid {
            eligible.push(entry.clone());
        } else if path.exists() {
            remove_plain_owned_file(root, &entry.filename)?;
        }
    }
    index.entries = eligible;
    enforce_bounds(root, index, limits)?;
    cleanup_unreferenced_files(root, index)
}

fn cleanup_unreferenced_files(
    root: &Path,
    index: &CacheIndex,
) -> Result<(), PromptCacheStorageError> {
    for item in fs::read_dir(root).map_err(|_| PromptCacheStorageError::Io)? {
        let item = item.map_err(|_| PromptCacheStorageError::Io)?;
        let name = item.file_name().to_string_lossy().to_string();
        if name == INDEX_NAME {
            continue;
        }
        if is_index_stage(&name) {
            let metadata =
                fs::symlink_metadata(item.path()).map_err(|_| PromptCacheStorageError::Io)?;
            if metadata.is_dir() && !metadata.file_type().is_symlink() {
                return Err(PromptCacheStorageError::UnsafePath);
            }
            fs::remove_file(item.path()).map_err(|_| PromptCacheStorageError::Io)?;
            continue;
        }
        let Some((_, _, extension)) = parse_owned_filename(&name) else {
            return Err(PromptCacheStorageError::UnsafePath);
        };
        let referenced =
            extension == "slot" && index.entries.iter().any(|entry| entry.filename == name);
        if extension == "pending" || !referenced {
            remove_plain_owned_file(root, &name)?;
        }
    }
    Ok(())
}

fn enforce_bounds(
    root: &Path,
    index: &mut CacheIndex,
    limits: PromptCacheLimits,
) -> Result<(), PromptCacheStorageError> {
    index.entries.sort_by(|left, right| {
        right
            .last_used_ms
            .cmp(&left.last_used_ms)
            .then_with(|| left.affinity.cmp(&right.affinity))
    });
    let mut kept = Vec::new();
    let mut total = 0u64;
    for entry in index.entries.drain(..) {
        let fits = kept.len() < limits.max_entries as usize
            && total
                .checked_add(entry.size_bytes)
                .is_some_and(|next| next <= limits.total_upper_bound_bytes);
        if fits {
            total += entry.size_bytes;
            kept.push(entry);
        } else {
            remove_plain_owned_file(root, &entry.filename)?;
        }
    }
    index.entries = kept;
    Ok(())
}

fn clear_owned_files(root: &Path) -> Result<(), PromptCacheStorageError> {
    for item in fs::read_dir(root).map_err(|_| PromptCacheStorageError::Io)? {
        let item = item.map_err(|_| PromptCacheStorageError::Io)?;
        let name = item.file_name().to_string_lossy().to_string();
        if name == INDEX_NAME || is_index_stage(&name) || parse_owned_filename(&name).is_some()
        {
            let metadata =
                fs::symlink_metadata(item.path()).map_err(|_| PromptCacheStorageError::Io)?;
            if metadata.is_dir() && !metadata.file_type().is_symlink() {
                return Err(PromptCacheStorageError::UnsafePath);
            }
            fs::remove_file(item.path()).map_err(|_| PromptCacheStorageError::Io)?;
        } else {
            return Err(PromptCacheStorageError::UnsafePath);
        }
    }
    Ok(())
}

fn is_index_stage(name: &str) -> bool {
    name == INDEX_PENDING_NAME || name.strip_prefix(INDEX_STAGE_PREFIX)
        .and_then(|suffix| suffix.split_once('-'))
        .is_some_and(|(pid, sequence)| pid.parse::<u32>().is_ok() && sequence.parse::<u64>().is_ok())
}

fn write_index(root: &Path, index: &CacheIndex) -> Result<(), PromptCacheStorageError> {
    use codevalanche_fs_journal::{atomic::{AtomicWrite, AtomicWriteOptions}, FsLimits};
    let bytes = serde_json::to_vec(index).map_err(|_| PromptCacheStorageError::Io)?;
    if bytes.len() > MAX_INDEX_BYTES || index.entries.len() > MAX_INDEX_ENTRIES {
        return Err(PromptCacheStorageError::Oversize);
    }
    let pending = root.join(INDEX_PENDING_NAME);
    let final_path = root.join(INDEX_NAME);
    match fs::symlink_metadata(&pending) {
        Ok(metadata)
            if metadata.is_file()
                && !metadata.file_type().is_symlink()
                && !is_reparse_point(&metadata) =>
        {
            fs::remove_file(&pending).map_err(|_| PromptCacheStorageError::Io)?;
        }
        Ok(_) => return Err(PromptCacheStorageError::UnsafePath),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(PromptCacheStorageError::Io),
    }
    let options = AtomicWriteOptions {
        preserve_permissions: false,
        temp_prefix: INDEX_STAGE_PREFIX.to_owned(),
        ..AtomicWriteOptions::durable()
    };
    let mut writer = AtomicWrite::begin_writable(&final_path, &options, &FsLimits::default())
        .map_err(|_| PromptCacheStorageError::Io)?;
    writer.write_all(&bytes).map_err(|_| PromptCacheStorageError::Io)?;
    writer.commit_writable().map_err(|_| PromptCacheStorageError::Io)
}

fn remove_plain_owned_file(root: &Path, filename: &str) -> Result<(), PromptCacheStorageError> {
    if parse_owned_filename(filename).is_none() {
        return Err(PromptCacheStorageError::UnsafePath);
    }
    let path = root.join(filename);
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            Err(PromptCacheStorageError::UnsafePath)
        }
        Ok(_) => fs::remove_file(path).map_err(|_| PromptCacheStorageError::Io),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(PromptCacheStorageError::Io),
    }
}

fn parse_owned_filename(filename: &str) -> Option<(&str, &str, &str)> {
    let mut parts = filename.split('.');
    let affinity = parts.next()?;
    let publication = parts.next()?;
    let extension = parts.next()?;
    if parts.next().is_some()
        || !is_hex(affinity, 64)
        || !is_hex(publication, 32)
        || (extension != "slot" && extension != "pending")
    {
        return None;
    }
    Some((affinity, publication, extension))
}

fn sha256_file(path: &Path, upper_bound: u64) -> Result<String, PromptCacheStorageError> {
    let metadata = plain_file_metadata(path)?;
    if metadata.len() > upper_bound {
        return Err(PromptCacheStorageError::Oversize);
    }
    let mut file = OpenOptions::new()
        .read(true)
        .open(path)
        .map_err(|_| PromptCacheStorageError::Io)?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| PromptCacheStorageError::Io)?;
        if read == 0 {
            break;
        }
        total = total
            .checked_add(read as u64)
            .filter(|total| *total <= upper_bound)
            .ok_or(PromptCacheStorageError::Oversize)?;
        hash.update(&buffer[..read]);
    }
    if total != metadata.len() {
        return Err(PromptCacheStorageError::UnsafePath);
    }
    Ok(to_hex(&hash.finalize()))
}

fn plain_file_metadata(path: &Path) -> Result<fs::Metadata, PromptCacheStorageError> {
    let metadata = fs::symlink_metadata(path).map_err(|_| PromptCacheStorageError::Io)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || is_reparse_point(&metadata) {
        return Err(PromptCacheStorageError::UnsafePath);
    }
    Ok(metadata)
}

fn require_plain_directory(path: &Path) -> Result<(), PromptCacheStorageError> {
    let metadata = fs::symlink_metadata(path).map_err(|_| PromptCacheStorageError::Io)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() || is_reparse_point(&metadata) {
        return Err(PromptCacheStorageError::UnsafePath);
    }
    Ok(())
}

#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_metadata: &fs::Metadata) -> bool {
    false
}

#[cfg(windows)]
fn harden_cache_acl(path: &Path) -> std::io::Result<()> {
    use codevalanche_process_supervisor::windows_process::{output_hidden, status_hidden, SystemTool};
    let output = output_hidden(&mut SystemTool::Whoami.command()?)?;
    if !output.status.success() {
        return Err(std::io::Error::other("whoami failed"));
    }
    let identity = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if identity.is_empty() {
        return Err(std::io::Error::other("current user identity unavailable"));
    }
    let grant = format!("{identity}:(OI)(CI)(F)");
    let mut command = SystemTool::Icacls.command()?;
    command
        .arg(path)
        .args(["/inheritance:r", "/grant:r", &grant])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let status = status_hidden(&mut command)?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| std::io::Error::other("prompt-cache ACL hardening failed"))
}

#[cfg(unix)]
fn harden_cache_acl(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(not(any(windows, unix)))]
fn harden_cache_acl(_path: &Path) -> std::io::Result<()> {
    Err(std::io::Error::other("prompt-cache ACL unsupported"))
}

fn is_hex(value: &str, width: usize) -> bool {
    value.len() == width
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Ș1 (28 Nov 2026), asked by the Coordinator: does this crate's own
/// replace survive two writers of the same file at once (the case the
/// single door had to wait out on Windows)? Eight writers, forty replaces
/// each, every staging file its own; a refusal is counted, not hidden.
#[cfg(test)]
mod s1_concurrent_replace_tests {
    use super::*;
    #[test]
    fn s1_two_writers_replacing_the_same_file_at_once_are_not_refused() {
        let root = std::env::temp_dir().join(format!("s1-prompt-cache-replace-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let target = std::sync::Arc::new(root.join("index.json"));
        let threads: Vec<_> = (0..8)
            .map(|writer| {
                let target = target.clone();
                std::thread::spawn(move || {
                    (0..40)
                        .filter(|n| {
                            let staged = target.with_file_name(format!("staged-{writer}-{n}"));
                            fs::write(&staged, vec![b'x'; 4000]).unwrap();
                            let refused = codevalanche_fs_journal::atomic::replace_writable_from(&staged, &target).is_err();
                            let _ = fs::remove_file(&staged);
                            refused
                        })
                        .count()
                })
            })
            .collect();
        let refused: usize = threads.into_iter().map(|t| t.join().unwrap()).sum();
        assert_eq!(fs::read(&*target).unwrap().len(), 4000);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(refused, 0, "{refused} of 320 replaces were refused");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    const NS_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const NS_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const AFFINITY_A: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const AFFINITY_B: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    const AFFINITY_C: &str = "3333333333333333333333333333333333333333333333333333333333333333";
    const PUB_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const PUB_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const PUB_C: &str = "cccccccccccccccccccccccccccccccc";

    struct Scratch(PathBuf);
    impl Scratch {
        fn new(label: &str) -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "codevalanche-prompt-cache-{label}-{}-{nonce}",
                std::process::id()
            ));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn limits() -> PromptCacheLimits {
        PromptCacheLimits {
            max_entries: 2,
            file_upper_bound_bytes: 4,
            total_upper_bound_bytes: 8,
        }
    }

    fn write_pending(
        storage: &mut PromptCacheStorage,
        affinity: &str,
        publication: &str,
        bytes: &[u8],
    ) {
        fs::write(
            storage.reserve_pending(affinity, publication).unwrap(),
            bytes,
        )
        .unwrap();
    }

    fn physical_slot_bytes(root: &Path) -> (usize, u64) {
        fs::read_dir(root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| parse_owned_filename(&entry.file_name().to_string_lossy()).is_some())
            .fold((0usize, 0u64), |(count, bytes), entry| {
                (count + 1, bytes + entry.metadata().unwrap().len())
            })
    }

    #[test]
    fn invalid_identity_and_acl_failure_refuse_before_cache_use() {
        let scratch = Scratch::new("identity-acl");
        assert_eq!(
            PromptCacheStorage::prepare_with_hardener(
                &scratch.0,
                "not-a-digest",
                limits(),
                |_| Ok(())
            )
            .unwrap_err(),
            PromptCacheStorageError::InvalidIdentity
        );
        assert_eq!(
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| {
                Err(std::io::Error::other("synthetic acl refusal"))
            })
            .unwrap_err(),
            PromptCacheStorageError::Acl
        );
    }

    #[test]
    fn pending_crash_files_and_namespace_mismatches_are_never_eligible() {
        let scratch = Scratch::new("pending-namespace");
        let mut first =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        write_pending(&mut first, AFFINITY_A, PUB_A, b"aaa");
        let pending = first.pending_path(AFFINITY_A, PUB_A).unwrap();
        assert!(pending.exists());
        let reopened =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        assert!(
            !pending.exists(),
            "a crash-pending file is ineligible and removed"
        );
        assert_eq!(reopened.restore_filename(AFFINITY_A), None);

        write_pending(&mut first, AFFINITY_A, PUB_A, b"aaa");
        first.publish_pending(AFFINITY_A, PUB_A, 1).unwrap();
        assert!(first.restore_filename(AFFINITY_A).is_some());
        let switched =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_B, limits(), |_| Ok(()))
                .unwrap();
        assert_eq!(switched.restore_filename(AFFINITY_A), None);
        assert_eq!(
            fs::read_dir(&scratch.0)
                .unwrap()
                .filter_map(Result::ok)
                .filter(|entry| entry.file_name() != "index.json")
                .count(),
            0,
        );
    }

    #[test]
    fn publication_is_regular_atomic_and_bounded_by_file_count_and_total_bytes() {
        let scratch = Scratch::new("publish-bounds");
        let mut storage =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        write_pending(&mut storage, AFFINITY_A, PUB_A, b"aaa");
        let final_a = storage.publish_pending(AFFINITY_A, PUB_A, 1).unwrap();
        assert!(!storage.pending_path(AFFINITY_A, PUB_A).unwrap().exists());
        assert_eq!(
            storage.restore_filename(AFFINITY_A).as_deref(),
            Some(final_a.as_str())
        );

        write_pending(&mut storage, AFFINITY_B, PUB_B, b"bbb");
        storage.publish_pending(AFFINITY_B, PUB_B, 2).unwrap();
        write_pending(&mut storage, AFFINITY_C, PUB_C, b"ccc");
        storage.publish_pending(AFFINITY_C, PUB_C, 3).unwrap();
        assert_eq!(
            storage.restore_filename(AFFINITY_A),
            None,
            "oldest entry is pruned"
        );
        assert!(storage.restore_filename(AFFINITY_B).is_some());
        assert!(storage.restore_filename(AFFINITY_C).is_some());

        write_pending(&mut storage, AFFINITY_A, PUB_A, b"overs");
        assert_eq!(
            storage.publish_pending(AFFINITY_A, PUB_A, 4),
            Err(PromptCacheStorageError::Oversize)
        );
        assert_eq!(storage.restore_filename(AFFINITY_A), None);

        let unsafe_final = scratch.0.join(format!("{AFFINITY_A}.{PUB_A}.slot"));
        fs::create_dir(&unsafe_final).unwrap();
        assert_eq!(storage.restore_filename(AFFINITY_A), None);
        assert_eq!(
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap_err(),
            PromptCacheStorageError::UnsafePath
        );
    }

    #[test]
    fn repeated_same_affinity_publication_is_recoverable_and_physically_bounded_without_reopen() {
        let scratch = Scratch::new("same-affinity-bounds");
        let mut storage =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        let publications = [PUB_A, PUB_B, PUB_C, "dddddddddddddddddddddddddddddddd"];
        let mut previous: Option<String> = None;
        for (ordinal, publication) in publications.into_iter().enumerate() {
            write_pending(&mut storage, AFFINITY_A, publication, b"aaa");
            let old = previous.clone();
            let next = storage
                .publish_pending_with_cleanup(
                    AFFINITY_A,
                    publication,
                    ordinal as u64 + 1,
                    |root, index| {
                        let on_disk = read_index(root)?.expect("published index");
                        assert_eq!(on_disk.entries[0].filename, index.entries[0].filename);
                        if let Some(old) = old.as_deref() {
                            assert!(
                                root.join(old).exists(),
                                "old cache is retained until the new index is durable"
                            );
                        }
                        cleanup_unreferenced_files(root, index)
                    },
                )
                .unwrap();
            previous = Some(next.clone());
            assert_eq!(
                storage.restore_filename(AFFINITY_A).as_deref(),
                Some(next.as_str())
            );
            let (count, bytes) = physical_slot_bytes(&scratch.0);
            assert_eq!(count, 1, "same-affinity versions leaked: {count}");
            assert!(
                bytes <= limits().total_upper_bound_bytes,
                "physical bytes {bytes}"
            );
        }
    }

    #[test]
    fn oversized_or_open_schema_index_is_bounded_and_cold() {
        let scratch = Scratch::new("bounded-index");
        let mut storage =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        write_pending(&mut storage, AFFINITY_A, PUB_A, b"aaa");
        storage.publish_pending(AFFINITY_A, PUB_A, 1).unwrap();
        fs::write(scratch.0.join(INDEX_NAME), vec![b'x'; MAX_INDEX_BYTES + 1]).unwrap();
        let reopened =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        assert_eq!(reopened.restore_filename(AFFINITY_A), None);
        assert_eq!(physical_slot_bytes(&scratch.0), (0, 0));

        fs::write(
            scratch.0.join(INDEX_NAME),
            format!(r#"{{"format":"{INDEX_FORMAT}","namespace":"{NS_A}","entries":[],"unexpected":true}}"#),
        )
        .unwrap();
        let closed =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        assert_eq!(closed.index.entries.len(), 0);

        let too_many = vec![
            json!({
                "affinity": AFFINITY_A,
                "filename": format!("{AFFINITY_A}.{PUB_A}.slot"),
                "sizeBytes": 3,
                "sha256": "a".repeat(64),
                "lastUsedMs": 1,
            });
            MAX_INDEX_ENTRIES + 1
        ];
        fs::write(
            scratch.0.join(INDEX_NAME),
            serde_json::to_vec(&json!({
                "format": INDEX_FORMAT,
                "namespace": NS_A,
                "entries": too_many,
            }))
            .unwrap(),
        )
        .unwrap();
        let entry_bounded =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        assert_eq!(entry_bounded.index.entries.len(), 0);
    }

    #[test]
    fn same_length_bit_flip_is_not_restore_eligible() {
        let scratch = Scratch::new("bit-flip");
        let mut storage =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        write_pending(&mut storage, AFFINITY_A, PUB_A, b"aaa");
        let filename = storage.publish_pending(AFFINITY_A, PUB_A, 1).unwrap();
        assert!(storage.restore_filename(AFFINITY_A).is_some());
        fs::write(scratch.0.join(filename), b"bbb").unwrap();
        assert_eq!(storage.restore_filename(AFFINITY_A), None);
        let reopened =
            PromptCacheStorage::prepare_with_hardener(&scratch.0, NS_A, limits(), |_| Ok(()))
                .unwrap();
        assert_eq!(reopened.restore_filename(AFFINITY_A), None);
        assert_eq!(physical_slot_bytes(&scratch.0), (0, 0));
    }

    #[cfg(windows)]
    #[test]
    fn real_windows_acl_is_protected_and_has_no_broad_inherited_grant() {
        let scratch = Scratch::new("windows-acl");
        let cache = scratch.0.join("active");
        PromptCacheStorage::prepare(&cache, NS_A, limits()).unwrap();
        let output = std::process::Command::new("icacls.exe")
            .arg(&cache)
            .output()
            .unwrap();
        assert!(output.status.success());
        let acl = String::from_utf8_lossy(&output.stdout);
        assert!(!acl.contains("(I)"), "inherited ACL survived: {acl}");
        for broad in ["Everyone", "BUILTIN\\Users", "Authenticated Users"] {
            assert!(!acl.contains(broad), "broad cache ACL survived: {acl}");
        }
    }
}

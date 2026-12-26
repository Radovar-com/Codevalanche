//! What an untracked file is, for the token of a review: the file and its content.
use super::{checked_discard_path, file_signature, git_path};
use crate::snapshots::sha256;
use sha2::{Digest, Sha256};
use std::{io::Read, path::Path};

pub fn untracked_identity(root: &Path, relative: &str) -> Option<String> {
    crate::read_scope::check().ok()?;
    let p = checked_discard_path(root, relative).ok()?;
    let meta = std::fs::symlink_metadata(&p).ok()?;
    let linked = codevalanche_platform::paths::is_link_or_reparse(&meta);
    if linked {
        let text = link_text(&p)?;
        let signature = link_signature(&p, &text)?;
        if link_text(&p)? != text || link_signature(&p, &text)? != signature {
            return None;
        }
        return Some(sha256(format!("link\0{signature}\0{text}").as_bytes()));
    }
    let mut file = std::fs::File::open(&p).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let signature = file_signature(&file)?;
    let mut hash = Sha256::new();
    hash.update(format!("file\0{signature}\0").as_bytes());
    let mut remaining = metadata.len();
    let mut buffer = [0u8; 65536];
    while remaining > 0 {
        crate::read_scope::check().ok()?;
        let take = remaining.min(buffer.len() as u64) as usize;
        let n = file.read(&mut buffer[..take]).ok()?;
        if n == 0 {
            return None;
        }
        hash.update(&buffer[..n]);
        remaining -= n as u64;
    }
    if file.read(&mut buffer[..1]).ok()? != 0 || file_signature(&file)? != signature {
        return None;
    }
    let path_file = std::fs::File::open(checked_discard_path(root, relative).ok()?).ok()?;
    if file_signature(&path_file)? != signature {
        return None;
    }
    Some(format!("{:x}", hash.finalize()))
}
#[cfg(windows)]
fn link_signature(path: &Path, text: &str) -> Option<String> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000 | 0x02000000)
        .open(path)
        .ok()?;
    let signature = file_signature(&file)?;
    let mut fields = signature.split(':').map(str::to_string).collect::<Vec<_>>();
    let mode = fields[2].parse::<u32>().ok()?;
    fields[2] = ((mode & 0o777) | 0o120000).to_string();
    fields[3] = text.len().to_string();
    Some(fields.join(":"))
}
#[cfg(not(windows))]
fn link_signature(path: &Path, _: &str) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(path).ok()?;
    let birth = m
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!(
        "{}:{}:{}:{}:{}:{}:{}",
        m.dev(),
        m.ino(),
        m.mode(),
        m.size(),
        m.mtime() as i128 * 1000000000 + m.mtime_nsec() as i128,
        m.ctime() as i128 * 1000000000 + m.ctime_nsec() as i128,
        birth
    ))
}
fn link_text(path: &Path) -> Option<String> {
    let p = std::fs::read_link(path).ok()?;
    let s = p.to_string_lossy();
    if let Some(p) = s.strip_prefix(r"\\?\UNC\") {
        Some(format!(r"\\{p}"))
    } else {
        Some(git_path(&p))
    }
}

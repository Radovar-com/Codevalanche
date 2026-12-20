use crate::{Error, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};
pub fn ensure(root: &Path) -> Result<()> {
    let mut ancestor = root;
    while !ancestor.exists() {
        ancestor = ancestor.parent().ok_or_else(|| {
            Error::new(
                500,
                "voice_store_invalid",
                "Voice store has no existing ancestor.",
            )
        })?
    }
    codevalanche_projects::fs::assert_physical_directory(ancestor)?;
    fs::create_dir_all(root)?;
    codevalanche_projects::fs::assert_physical_directory(root)
}
pub fn path(root: &Path, relative: &str, write: bool) -> Result<PathBuf> {
    crate::attachments::disk::path(root, relative, write)
}
pub fn read(root: &Path, relative: &str) -> Result<Option<Vec<u8>>> {
    if !root.exists() {
        return Ok(None);
    }
    match fs::read(path(root, relative, false)?) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
pub fn json(root: &Path, relative: &str) -> Result<Option<serde_json::Value>> {
    read(root, relative)?
        .map(|b| serde_json::from_slice(&b).map_err(Into::into))
        .transpose()
}
pub fn write(root: &Path, relative: &str, bytes: &[u8]) -> Result<()> {
    ensure(root)?;
    crate::attachments::disk::write(root, relative, bytes)
}
pub fn write_json(
    root: &Path,
    relative: &str,
    value: &serde_json::Value,
    newline: bool,
) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    if newline {
        bytes.push(b'\n')
    }
    write(root, relative, &bytes)
}
pub fn verified(root: &Path, relative: &str, bytes: u64, sha: &str) -> Result<bool> {
    if !root.exists() {
        return Ok(false);
    }
    let target = path(root, relative, false)?;
    let meta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() != bytes {
        return Ok(false);
    }
    let mut file = File::open(path(root, relative, false)?)?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hash.finalize()) == sha)
}

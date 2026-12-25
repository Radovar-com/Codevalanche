//! A file as its bytes, and as text when it is text.
use super::{err, tree};
use crate::{fs, ProjectsResult};
use std::path::Path;

pub fn required_bytes(root: &Path, path: &str) -> ProjectsResult<Vec<u8>> {
    let target = fs::checked_path(root, path, false)?;
    let metadata = std::fs::metadata(&target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            err(
                404,
                "workspace_file_not_found",
                format!("Workspace file not found: {path}"),
            )
        } else {
            e.into()
        }
    })?;
    if !metadata.is_file() {
        return Err(err(
            500,
            "workspace_file_not_file",
            format!("Workspace path is not a file: {path}"),
        ));
    }
    Ok(std::fs::read(target)?)
}
pub fn not_text(bytes: &[u8]) -> bool {
    bytes.contains(&0) || std::str::from_utf8(bytes).is_err()
}
pub fn decode(bytes: &[u8], path: &str) -> ProjectsResult<String> {
    String::from_utf8(bytes.to_vec()).map_err(|_| {
        err(
            422,
            "workspace_file_not_utf8",
            format!("{} Path: {path}", tree::NOT_UTF8),
        )
    })
}

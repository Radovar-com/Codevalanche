//! Which folders may become a project.
use crate::{registry::{error, physical}, ProjectsResult};
use std::{fs, path::{Path, PathBuf}};

/// A folder somebody adds as a project. One on the network (a share, a mapped
/// drive, a WSL folder) is refused by name: no agent may start in it.
pub(crate) fn project_folder(path: &Path) -> ProjectsResult<PathBuf> {
    let shared = |path: &Path| {
        let text = path.to_string_lossy().replace('/', "\\");
        text.strip_prefix(r"\\?\").map_or(text.starts_with(r"\\"), |rest| rest.get(..4).is_some_and(|head| head.eq_ignore_ascii_case(r"UNC\")))
    };
    if cfg!(windows) && (shared(path) || fs::canonicalize(path).is_ok_and(|real| shared(&real))) {
        return Err(error(400, "network_folder_unsupported", "network_folder_unsupported"));
    }
    physical(path)
}

use super::{path, valid_key, Path, PathBuf, Result};

pub(super) fn index_keys(directory: PathBuf) -> Result<Vec<String>> {
    let entries = match std::fs::read_dir(directory) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut names = entries
        .map(|r| r.map(|e| e.file_name().to_string_lossy().into_owned()))
        .collect::<std::io::Result<Vec<_>>>()?;
    names.retain(|s| valid_key(s));
    names.sort();
    Ok(names)
}

/// HEAD is the sole publication point. Check the same index as `all`,
/// including new conversations, without opening message pages or commits.
/// Include generations available for recovery when the marker is missing.
pub fn publication_revisions(root: &Path) -> Result<Vec<(String, Option<String>)>> {
    let base = ".creator/conversation-messages-v2";
    let mut revisions = Vec::new();
    for store in index_keys(path(root, base, false)?)? {
        let directory = format!("{base}/{store}");
        for chat in index_keys(path(root, &directory, false)?)? {
            let file = format!("{directory}/{chat}/HEAD.json");
            let revision = codevalanche_projects::fs::verified_file_revision(&path(root, &file, false)?)?;
            revisions.push((file, revision));
        }
        revisions.push((directory, None));
    }
    Ok(revisions)
}

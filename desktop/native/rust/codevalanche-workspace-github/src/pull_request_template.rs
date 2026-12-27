use codevalanche_github::error::GithubError;
use serde_json::{json, Value};
use std::path::Path;

/// Fills the body with the repository's own template, and says which one it was.
pub(crate) fn fill_template(root: &Path, body: &mut Value) -> Result<Value, GithubError> {
    use std::io::Read;
    let unreadable = || GithubError::new("pull_request_template_unreadable", "pull_request_template_unreadable");
    let explicit = body.get("body").is_some();
    let mut template = Value::Null;
    let mut content = String::new();
    for (directory, relative) in [(".github", ".github"), ("root", ""), ("docs", "docs")] {
        let dir = root.join(relative);
        match std::fs::symlink_metadata(&dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !relative.is_empty() => continue,
            Ok(meta) if !meta.is_dir() && !meta.is_symlink() => continue,
            Err(_) => return Err(unreadable()),
            _ => {}
        }
        codevalanche_projects::fs::assert_physical_directory(&dir).map_err(|_| unreadable())?;
        let mut names = Vec::new();
        for entry in std::fs::read_dir(&dir).map_err(|_| unreadable())? {
            let entry = entry.map_err(|_| unreadable())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.to_ascii_lowercase().strip_prefix("pull_request_template")
                .is_some_and(|s| ["", ".md", ".markdown", ".txt"].contains(&s))
                && !entry.file_type().map_err(|_| unreadable())?.is_dir()
            {
                names.push(name);
            }
        }
        names.sort_by_key(|s| (s.to_ascii_lowercase(), s.clone()));
        if let Some(name) = names.first() {
            let path = codevalanche_projects::fs::checked_path(&dir, name, false)
                .map_err(|_| unreadable())?;
            if !path.is_file() {
                return Err(unreadable());
            }
            // Same limit as the PR body. Refuse before generation, checkout
            // or push, even when the editor has since supplied custom text.
            std::fs::File::open(&path).map_err(|_| unreadable())?
                .take(80_001).read_to_string(&mut content).map_err(|_| unreadable())?;
            if content.contains('\0') || content.encode_utf16().count() > crate::boundary::PR_BODY_UTF16 {
                return Err(unreadable());
            }
            let relative = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
            template = json!({"kind":"single","relativePath":relative,"name":null,"directory":directory});
            break;
        }
    }
    if explicit && body["body"] != content {
        return Ok(Value::Null);
    }
    body["body"] = json!(content);
    Ok(template)
}

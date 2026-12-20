//! Standalone browser copies stay beside their immutable source version and leave with that version.
use super::{catalog, document, id, missing, store, MAX_BYTES};
use crate::{files::tree, fs, ProjectsContext, ProjectsResult};
use std::{
    io::Read,
    path::{Path, PathBuf},
};

const PREFIX: &str = "browser-";
const MAX_EXPORT: usize = MAX_BYTES + 32 * 1024;
fn fingerprint(name: &str) -> Option<&str> {
    name.strip_prefix(PREFIX)?
        .strip_suffix(".html")
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}
pub(super) fn matches(folder: &Path, name: &str) -> ProjectsResult<bool> {
    let Some(expected) = fingerprint(name) else {
        return Ok(false);
    };
    let file = fs::open_verified(&fs::checked_path(folder, name, false)?)?;
    if !file.metadata()?.is_file() || file.metadata()?.len() > MAX_EXPORT as u64 {
        return Ok(false);
    }
    let mut bytes = Vec::new();
    file.take(MAX_EXPORT as u64 + 1).read_to_end(&mut bytes)?;
    Ok(bytes.len() <= MAX_EXPORT && tree::hash(&bytes) == expected)
}
pub(super) fn clear(folder: &Path) -> ProjectsResult<()> {
    for entry in std::fs::read_dir(folder)? {
        let name = entry?.file_name();
        if let Some(name) = name.to_str() {
            if matches(folder, name)? {
                std::fs::remove_file(fs::checked_path(folder, name, true)?)?;
            }
        }
    }
    Ok(())
}
pub fn browser_export(
    ctx: &ProjectsContext,
    project: &str,
    page_id: &str,
    version: Option<u32>,
    render: impl FnOnce(&str) -> ProjectsResult<String>,
) -> ProjectsResult<PathBuf> {
    let id = id(page_id)?;
    catalog::mutate_existing(ctx, project, "workspace.read", |root| {
        let page = store::page(root, project, id)?;
        let number = version.map(u64::from).unwrap_or(page.latest_version);
        let v = page
            .versions
            .iter()
            .find(|v| v.version == number)
            .ok_or_else(missing)?;
        let relative = store::version_path(id, number);
        let source = document(root, &relative)?;
        if tree::hash(source.as_bytes()) != v.sha256 {
            return Err(store::corrupt());
        }
        let export = render(&source)?;
        if export.len() > MAX_EXPORT {
            return Err(super::invalid_issue("page_export_too_large", "The exported page is too large."));
        }
        let folder = fs::checked_path(root, &format!("{id}/v{number:04}"), false)?;
        let name = format!("{PREFIX}{}.html", tree::hash(export.as_bytes()));
        let path = fs::checked_path(&folder, &name, true)?;
        if path.try_exists()? {
            if !matches(&folder, &name)? {
                return Err(store::corrupt());
            }
        } else {
            fs::write_atomic(&path, export.as_bytes())?;
        }
        Ok(path)
    })?
    .ok_or_else(missing)
}

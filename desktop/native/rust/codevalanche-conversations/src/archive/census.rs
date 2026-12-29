use crate::{Context, Error, Result};
use codevalanche_projects::{fs as disk, registry};
use serde_json::Value;
use crate::imports::wire::{self, RemovedProject, UnlistedProject};

pub(crate) const CENSUS_MAX: usize = 5000;
use std::{
    fs,
    path::{Path, PathBuf},
};
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
pub(crate) fn read_fixed(root: &Path, relative: &str, max: u64) -> Result<Option<Value>> {
    let file = disk::checked_path(root, relative, false)?;
    let meta = match fs::symlink_metadata(&file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() || meta.len() > max {
        return Err(Error::new(
            500,
            "archive_metadata_invalid",
            "Invalid workspace archive metadata.",
        ));
    }
    Ok(Some(disk::read_json(&file)?))
}
pub(crate) fn registry_ids(ctx: &Context) -> Result<Vec<String>> {
    let root = ctx.projects.tenant_root()?;
    if !root.exists() {
        return Ok(Vec::new());
    }
    disk::assert_physical_directory(&root)?;
    let mut ids = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let id = entry.file_name().to_string_lossy().to_string();
        if entry.file_type()?.is_dir() && codevalanche_projects::context::valid_workspace_id(&id) {
            ids.push(id);
        }
    }
    ids.sort();
    Ok(ids)
}
/// Registry validation owns the path; the census never traverses the code folder.
pub(crate) fn manifest(ctx: &Context, id: &str) -> Result<Value> {
    let m = registry::read_sidecar_manifest(&ctx.projects, id)?;
    ctx.projects.authorize_workspace(&m, "workspace.read")?;
    Ok(m)
}
fn marker(ctx: &Context, id: &str, root: &Path) -> Option<Value> {
    read_fixed(root, "registry-removed.json", 1024 * 1024)
        .ok()
        .flatten()
        .filter(|m| {
            text(m, "workspaceId") == id
                && text(m, "tenantId") == ctx.projects.tenant_id
                && chrono::DateTime::parse_from_rfc3339(text(m, "removedAt")).is_ok()
                && m.get("removedBy")
                    .is_some_and(|v| v.is_null() || v.is_string())
                && m["note"].is_string()
                && m.get("appDataDeletedAt").is_none_or(|v| {
                    v.as_str()
                        .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
                })
        })
}
fn pointer(root: &Path) -> Option<PathBuf> {
    read_fixed(root, ".creator/workspace-root.json", 1024 * 1024)
        .ok()
        .flatten()
        .and_then(|p| {
            p["rootDir"]
                .as_str()
                .filter(|s| Path::new(s).is_absolute())
                .map(PathBuf::from)
        })
}
pub fn list(ctx: &Context) -> Result<(Vec<Value>, Vec<Value>)> {
    let (removed, unlisted) = rows(ctx)?;
    Ok((
        removed.iter().map(wire::value).collect::<Result<_>>()?,
        unlisted.iter().map(wire::value).collect::<Result<_>>()?,
    ))
}
pub(super) fn rows(ctx: &Context) -> Result<(Vec<RemovedProject>, Vec<UnlistedProject>)> {
    let mut removed = Vec::new();
    let mut unlisted = Vec::new();
    for id in registry_ids(ctx)? {
        let root = ctx.projects.workspace_dir(&id)?;
        let meta = root.join(".creator");
        let marker = marker(ctx, &id, &root);
        if disk::assert_physical_directory(&meta).is_err() {
            if disk::checked_path(&root, "registry-deletion-intent.json", false)
                .is_ok_and(|p| p.exists())
            {
                let intent = read_fixed(&root, "registry-deletion-intent.json", 1024 * 1024)
                    .ok()
                    .flatten()
                    .unwrap_or(Value::Null);
                let name = text(&intent, "name");
                if removed.len() < CENSUS_MAX {
                    removed.push(RemovedProject {
                        workspace_id: id.clone(),
                        name: (if name.trim().is_empty() { id.as_str() } else { name }).into(),
                        kind: "in_app_data".into(), code_folder: path_text(&root),
                        removed_at: marker.as_ref().map(|m| text(m, "removedAt"))
                            .filter(|s| !s.is_empty()).unwrap_or(text(&intent, "createdAt")).into(),
                        cleanup_incomplete: Some(true),
                    });
                }
            }
            continue;
        }
        if let Some(marker) = marker {
            if !text(&marker, "appDataDeletedAt").is_empty() {
                continue;
            }
            let Ok(m) = manifest(ctx, &id) else { continue };
            let p = pointer(&root);
            if removed.len() < CENSUS_MAX {
                removed.push(RemovedProject {
                    workspace_id: id, name: text(&m, "name").into(),
                    kind: (if p.is_some() { "adopted" } else { "in_app_data" }).into(),
                    code_folder: path_text(p.as_deref().unwrap_or(&root)),
                    removed_at: text(&marker, "removedAt").into(), cleanup_incomplete: None,
                });
            }
            continue;
        }
        if unlisted.len() >= CENSUS_MAX {
            continue;
        }
        let missing = read_fixed(&root, "registry-missing.json", 1024 * 1024)
            .ok()
            .flatten();
        let unreadable = if missing.is_none() {
            read_fixed(&root, "registry-unreadable.json", 1024 * 1024)
                .ok()
                .flatten()
        } else {
            None
        };
        let row = if let Some(m) = missing {
            let p = PathBuf::from(text(&m, "rootDir"));
            if p.is_absolute() && fs::symlink_metadata(&p).is_err() {
                Some(UnlistedProject {
                    workspace_id: id.clone(), kind: "folder_missing".into(), path: path_text(&p),
                    reason: None, since: text(&m, "firstSeenMissingAt").into(), name: String::new(),
                })
            } else {
                None
            }
        } else if let Some(m) = unreadable {
            let p = pointer(&root).unwrap_or_else(|| root.clone());
            let reason = text(&m, "reason").trim();
            Some(UnlistedProject {
                workspace_id: id.clone(), kind: "unreadable".into(), path: path_text(&p),
                reason: (!reason.is_empty()).then(|| reason.to_owned()),
                since: text(&m, "firstSeenUnreadableAt").into(), name: String::new(),
            })
        } else {
            None
        };
        if let Some(mut row) = row {
            let m = manifest(ctx, &id).ok();
            row.name = m
                .as_ref()
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    Path::new(&row.path)
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(id.clone())
                });
            unlisted.push(row);
        }
    }
    removed.sort_by(|a, b| b.removed_at.cmp(&a.removed_at));
    unlisted.sort_by(|a, b| b.since.cmp(&a.since));
    Ok((removed, unlisted))
}
pub(crate) fn path_text(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

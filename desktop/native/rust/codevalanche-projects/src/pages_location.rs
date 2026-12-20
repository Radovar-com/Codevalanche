//! Keep page bytes inside the project registry and outside ordinary Git discovery.
use super::{invalid, scope, store};
use crate::{files::lease::DirectoryLease, fs, ProjectsContext, ProjectsResult};
use serde_json::json;
use std::{
    io::Read,
    path::{Path, PathBuf},
};

const IGNORE: &str = ".gitignore";

fn ignored(root: &Path) -> ProjectsResult<bool> {
    let path = fs::checked_path(root, IGNORE, false)?;
    let mut file = match fs::open_verified(&path) {
        Ok(file) => file,
        Err(e) if e.status == 404 => return Ok(false),
        Err(e) => return Err(e),
    };
    let mut bytes = Vec::new();
    file.by_ref().take(4).read_to_end(&mut bytes)?;
    if bytes == b"*" || bytes == b"*\n" || bytes == b"*\r\n" {
        return Ok(true);
    }
    Err(invalid(
        "The page store contains a different Git ignore rule. Its contents were preserved.",
    ))
}

/// Called under the registry lease, before publishing any content or its identifying metadata.
fn ensure_ignore(root: &Path) -> ProjectsResult<()> {
    if !ignored(root)? {
        fs::write_atomic(&fs::checked_path(root, IGNORE, true)?, b"*\n")?;
    }
    Ok(())
}

pub(super) fn storage_root(
    workspace: &Path,
    project: &str,
    create: bool,
) -> ProjectsResult<Option<PathBuf>> {
    let root = fs::checked_path(workspace, ".creator/pagini", create)?;
    if !root.try_exists()? {
        if !create {
            return Ok(None);
        }
        std::fs::create_dir_all(&root)?;
    }
    let marker = fs::checked_path(&root, "store.json", create)?;
    let identity = json!({"kind":"codevalanche-pages","schema":1,"projectId":project});
    match fs::read_json(&marker) {
        Ok(value) if value == identity => {
            if create {
                ensure_ignore(&root)?;
            }
        }
        Ok(_) => return Err(store::corrupt()),
        Err(e) if e.status == 404 && !create => return Ok(None),
        Err(e) if e.status == 404 => {
            // A crash between the ignore and ownership markers leaves just our ignore file.
            for entry in std::fs::read_dir(&root)? {
                if entry?.file_name() != IGNORE {
                    return Err(invalid(
                        "The page store location already contains other files.",
                    ));
                }
            }
            ensure_ignore(&root)?;
            fs::write_json(&marker, &identity)?;
        }
        Err(e) => return Err(e),
    }
    Ok(Some(root))
}

pub(super) fn open_store(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Option<PathBuf>> {
    let workspace = scope(ctx, id, "workspace.read")?;
    if !workspace.try_exists()? {
        return Ok(None);
    }
    let root = storage_root(&workspace, id, false)?;
    if let Some(existing) = &root {
        if !ignored(existing)? || super::deletion::pending(existing)?.is_some() || super::boards::pending(existing)? {
            // Upgrade valid stores on first open, even if nobody publishes another version.
            let _mutation = crate::files::mutation_lock();
            scope(ctx, id, "workspace.read")?;
            let lease = DirectoryLease::workspace_at(ctx, &workspace)?;
            scope(ctx, id, "workspace.read")?;
            let reopened = storage_root(&workspace, id, false)?;
            if let Some(owned) = &reopened {
                ensure_ignore(owned)?;
                if super::boards::pending(owned)? {
                    store::repair(owned, id)?;
                    super::boards::repair(owned, id)?;
                }
                if let Err(e) = super::deletion::resume(owned, id) {
                    // A newer app owns its pending operation. Existing pages must remain browsable.
                    if e.code != "page_kind_unsupported" {
                        return Err(e);
                    }
                }
            }
            lease.finish()?;
            return Ok(reopened);
        }
    }
    Ok(root)
}

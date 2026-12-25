//! A human deletion first unlists the page atomically, then erases only its verified owned version files.
use super::{catalog, id, missing, store};
use crate::{fs, ProjectsContext, ProjectsResult};
use std::{collections::BTreeSet, fs as disk, path::Path};
use uuid::Uuid;

fn owned_files(root: &Path, page: &store::Page) -> ProjectsResult<()> {
    let expected: BTreeSet<_> = page.versions.iter().map(|v| format!("v{:04}", v.version)).collect();
    for entry in disk::read_dir(root)? {
        let entry = entry?;
        // The manifest and the page's comment threads are the page's own files beside its versions.
        if entry.file_name() == "pagina.json" || entry.file_name() == "threads.json" || entry.file_name() == "draft.json" {
            continue;
        }
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| store::corrupt())?;
        if !expected.contains(&name) {
            return Err(store::corrupt());
        }
        let dir = fs::checked_path(root, &name, false)?;
        fs::assert_physical_directory(&dir)?;
        for child in disk::read_dir(&dir)? {
            let file = child?.file_name();
            if file != "index.html"
                && !file
                    .to_str()
                    .is_some_and(|name| super::export::matches(&dir, name).unwrap_or(false))
            {
                return Err(store::corrupt());
            }
        }
        let file = fs::checked_path(&dir, "index.html", false)?;
        // Its text may have changed or be gone since: a page that no longer opens can still be deleted.
        if file.try_exists()? && !fs::open_verified(&file)?.metadata()?.is_file() {
            return Err(store::corrupt());
        }
    }
    Ok(())
}

fn finish(root: &Path, project: &str, page_id: Uuid) -> ProjectsResult<()> {
    let folder = fs::checked_path(root, &format!(".deleting-{page_id}"), true)?;
    let manifest = fs::checked_path(&folder, "pagina.json", true)?;
    if manifest.try_exists()? {
        let page = store::decode_page(fs::read_json(&manifest)?, project, page_id)?;
        if page.page_id != page_id || page.project_id != project {
            return Err(store::corrupt());
        }
        owned_files(&folder, &page)?;
        for v in &page.versions {
            let version = fs::checked_path(&folder, &format!("v{:04}", v.version), true)?;
            if !version.try_exists()? {
                continue;
            }
            super::export::clear(&version)?;
            let html = fs::checked_path(&version, "index.html", true)?;
            if html.try_exists()? {
                disk::remove_file(html)?;
            }
            disk::remove_dir(version)?;
        }
        let threads = fs::checked_path(&folder, "threads.json", true)?;
        if threads.try_exists()? {
            disk::remove_file(threads)?;
        }
        let draft = fs::checked_path(&folder, "draft.json", true)?;
        if draft.try_exists()? {
            disk::remove_file(draft)?;
        }
        disk::remove_file(manifest)?;
    }
    disk::remove_dir(&folder)?;
    Ok(())
}

pub(super) const INTENT: &str = "deletion.json";

pub(super) fn pending(root: &Path) -> ProjectsResult<Option<Uuid>> {
    let path = fs::checked_path(root, INTENT, false)?;
    match fs::read_json(&path) {
        Ok(value) => Ok(serde_json::from_value(value)?),
        Err(e) if e.status == 404 => Ok(None),
        Err(e) => Err(e),
    }
}

pub(super) fn resume(root: &Path, project: &str) -> ProjectsResult<()> {
    let Some(page_id) = pending(root)? else {
        return Ok(());
    };
    let live = fs::checked_path(root, &page_id.to_string(), true)?;
    let staged = fs::checked_path(root, &format!(".deleting-{page_id}"), true)?;
    if live.try_exists()? {
        if staged.try_exists()? {
            return Err(store::corrupt());
        }
        let page = store::page(root, project, page_id)?;
        owned_files(&live, &page)?;
        codevalanche_fs_journal::atomic::move_entry(&live, &staged)?;
    }
    if staged.try_exists()? {
        finish(root, project, page_id)?;
    }
    store::save(root, INTENT, &serde_json::Value::Null)
}

pub fn delete_page(ctx: &ProjectsContext, project: &str, page_id: &str) -> ProjectsResult<()> {
    let id = id(page_id)?;
    catalog::mutate_existing(ctx, project, "workspace.edit", |root| {
        let previous = pending(root).ok().flatten();
        super::journal::deletion(root, project)?;
        let live = fs::checked_path(root, &id.to_string(), true)?;
        // An interrupted deletion that could not be finished leaves the page where it was.
        if previous == Some(id) && !live.try_exists()? {
            return Ok(());
        }
        let page = store::page(root, project, id)?;
        let staged = fs::checked_path(root, &format!(".deleting-{id}"), true)?;
        if staged.try_exists()? {
            return Err(store::corrupt());
        }
        owned_files(&live, &page)?;
        store::save(root, INTENT, &id)?;
        resume(root, project)
    })?
    .ok_or_else(missing)
}

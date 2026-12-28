//! Project-scoped reads expose only committed versions. Conversation tombstones outlive interrupted cleanups.
use super::{document, id, missing, open_store, scope, storage_root, store};
use crate::{
    files::{lease::DirectoryLease, tree},
    fs, registry, ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::Value;
use std::{collections::BTreeSet, path::Path};

pub fn read_working_html(
    ctx: &ProjectsContext,
    project: &str,
    cwd: &Path,
    relative: &str,
) -> ProjectsResult<String> {
    scope(ctx, project, "workspace.read")?;
    let path = super::request::require_html(tree::safe_artifact_path(relative))?;
    document(cwd, &tree::readable(&path)?)
}

fn deleted_authors(ctx: &ProjectsContext, project: &str) -> ProjectsResult<BTreeSet<String>> {
    let manifest = registry::read_manifest_raw(ctx, project)?;
    let metadata = ctx.metadata_root(&manifest)?;
    deleted_at(&metadata)
}

pub(super) fn deleted_at(metadata: &Path) -> ProjectsResult<BTreeSet<String>> {
    let path = fs::checked_path(metadata, ".creator/archive-deletions.json", false)?;
    let rows = match fs::read_json(&path) {
        Ok(value) => value,
        Err(e) if e.status == 404 => return Ok(BTreeSet::new()),
        Err(e) => return Err(e),
    };
    let rows = rows.as_array().ok_or_else(store::corrupt)?;
    Ok(rows
        .iter()
        .filter_map(|r| r["conversationId"].as_str().map(str::to_owned))
        .collect())
}
fn apply_tombstones(page: &mut store::Page, deleted: &BTreeSet<String>) -> bool {
    if page
        .created_by
        .conversation_id
        .as_ref()
        .is_some_and(|id| deleted.contains(id))
    {
        page.created_by.conversation_id = None;
        true
    } else {
        false
    }
}

pub fn list(ctx: &ProjectsContext, project: &str) -> ProjectsResult<Vec<Value>> {
    let Some(root) = open_store(ctx, project)? else {
        return Ok(Vec::new());
    };
    list_at(&root, project, &deleted_authors(ctx, project)?)
}

pub(super) fn list_at(root: &Path, project: &str, deleted: &BTreeSet<String>) -> ProjectsResult<Vec<Value>> {
    let mut result = Vec::new();
    for id in store::page_ids(root)? {
        match store::summary(root, project, id) {
            Ok(mut summary) => {
                if summary["createdBy"]["conversationId"]
                    .as_str()
                    .is_some_and(|v| deleted.contains(v))
                {
                    summary["createdBy"]["conversationId"] = Value::Null;
                }
                result.push(summary);
            }
            // One damaged page must not hide the others, nor vanish without a word. Its file stays as it is.
            Err(_) => result.extend(store::damaged(root, id)),
        }
    }
    result.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
    Ok(result)
}

pub fn detail(
    ctx: &ProjectsContext,
    project: &str,
    page_id: &str,
    number: Option<u32>,
) -> ProjectsResult<Value> {
    let root = open_store(ctx, project)?.ok_or_else(missing)?;
    let id = id(page_id)?;
    let mut page = store::page(&root, project, id)?;
    apply_tombstones(&mut page, &deleted_authors(ctx, project)?);
    let number = number.map(u64::from).unwrap_or(page.latest_version);
    let version = page
        .versions
        .iter()
        .find(|v| v.version == number)
        .ok_or_else(missing)?;
    let source = document(&root, &store::version_path(id, number))?;
    if source.len() != version.bytes || tree::hash(source.as_bytes()) != version.sha256 {
        return Err(store::corrupt());
    }
    Ok(super::replies::PageDetail {
        ok: super::replies::Yes, workspace_id: project.into(), page_id: id,
        version: number, source, page,
    }.body())
}

pub fn read_version(
    ctx: &ProjectsContext,
    project: &str,
    page_id: &str,
    version: Option<u32>,
) -> ProjectsResult<String> {
    match detail(ctx, project, page_id, version)?["source"].take() {
        Value::String(source) => Ok(source),
        _ => Err(store::corrupt()),
    }
}
pub fn read(ctx: &ProjectsContext, project: &str, page_id: &str) -> ProjectsResult<String> {
    read_version(ctx, project, page_id, None)
}

pub(super) fn mutate_existing<T>(
    ctx: &ProjectsContext,
    project: &str,
    authority: &str,
    action: impl FnOnce(&Path) -> ProjectsResult<T>,
) -> ProjectsResult<Option<T>> {
    let _mutation = crate::files::mutation_lock();
    let workspace = scope(ctx, project, authority)?;
    if !workspace.try_exists()? || storage_root(&workspace, project, false)?.is_none() {
        return Ok(None);
    }
    let lease = DirectoryLease::workspace_at(ctx, &workspace)?;
    scope(ctx, project, authority)?;
    let root = storage_root(&workspace, project, true)?.ok_or_else(missing)?;
    super::journal::saves(&root, project)?;
    let result = action(&root)?;
    lease.finish()?;
    Ok(Some(result))
}

pub fn detach_deleted_conversation(
    ctx: &ProjectsContext,
    project: &str,
    conversation: &str,
) -> ProjectsResult<()> {
    mutate_existing(ctx, project, "workspace.read", |root| {
        let deleted = deleted_authors(ctx, project)?;
        if !deleted.contains(conversation) {
            return Err(ProjectsError::new(
                409,
                "conversation_not_deleted",
                "This conversation still exists.",
            ));
        }
        for id in store::page_ids(root)? {
            let mut page = match store::page(root, project, id) {
                Ok(page) => page,
                Err(e) if e.code == "page_kind_unsupported" => continue,
                Err(e) => return Err(e),
            };
            if apply_tombstones(&mut page, &deleted) {
                store::save(root, &format!("{id}/pagina.json"), &page)?;
            }
        }
        Ok(())
    })?;
    Ok(())
}

use crate::imports::wire;
use super::{census, ArchiveEvidence, PROJECTLESS_SCOPE};
use crate::{imports::raw::Json, Context, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reference {
    pub workspace_id: String,
    pub conversation_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub project_id: String,
    pub conversation_ids: Vec<Reference>,
}
pub(super) use codevalanche_projects::registry::ConversationDeletion as Tombstone;
fn refusal(reason: &str) -> Error {
    Error::new(409, reason, format!("archive_conversation_{reason}"))
}
pub fn validate(request: &Request) -> bool {
    let id = |s: &str| {
        !s.is_empty()
            && s.len() <= wire::ARCHIVE_ID
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    };
    (request.project_id == PROJECTLESS_SCOPE || id(&request.project_id))
        && !request.conversation_ids.is_empty()
        && request.conversation_ids.len() <= wire::CHAT_BATCH
        && request.conversation_ids.iter().all(|r| {
            id(&r.workspace_id)
                && !r.conversation_id.is_empty()
                && r.conversation_id.encode_utf16().count() <= wire::CHAT_UTF16
        })
}
pub(super) fn tombstones(creator: &Path) -> Result<Vec<Tombstone>> {
    let path = codevalanche_projects::fs::checked_path(creator, "archive-deletions.json", false)?;
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let rows: Vec<Tombstone> = serde_json::from_slice(&bytes)?;
    if rows.iter().any(|r| {
        r.conversation_id.is_empty()
            || r.conversation_id.encode_utf16().count() > wire::CHAT_UTF16
            || chrono::DateTime::parse_from_rfc3339(&r.deleted_at).is_err()
    }) {
        return Err(refusal("error"));
    }
    Ok(rows)
}
/// Every chat deleted in any project of the tenant, from its tombstones,
/// under the project it was deleted from: the agent journal forgets them too
/// (Maintainer, 24 Nov 2026), including the chats deleted before the journal
/// could. Unreadable projects are skipped.
///
/// Always with the project. A chat id alone is not a chat: every project
/// older than 11 Oct 2026 has one called `default`. The project is the
/// folder the tombstone was read from, not the tombstone's own `projectId`
/// (a projectless task's names its scope, not a folder).
///
/// With them, every chat of a project whose own data was deleted (Remove
/// project): its folder and tombstones are gone, so the projects owner kept
/// the ids in the profile (`registry::deleted_project_chats`).
pub fn deleted_by_project(ctx: &Context) -> BTreeMap<String, BTreeSet<String>> {
    let mut ids = BTreeMap::<String, BTreeSet<String>>::new();
    for (project, chats) in codevalanche_projects::registry::deleted_project_chats(&ctx.projects) {
        // Listed again (the same folder added back): not a deleted project.
        if ctx.projects.manifest(&project).is_err() {
            ids.entry(project).or_default().extend(chats);
        }
    }
    let Ok(root) = ctx.projects.tenant_root() else { return ids };
    let Ok(entries) = std::fs::read_dir(root) else { return ids };
    for entry in entries.filter_map(std::result::Result::ok) {
        let Some(id) = entry.file_name().to_str().map(str::to_owned) else { continue };
        // Tombstones live in the project's metadata folder (its own folder
        // for most projects).
        let metadata = ctx.projects.manifest(&id).and_then(|m| ctx.projects.metadata_root(&m));
        for dir in [metadata.ok(), ctx.projects.workspace_dir(&id).ok()].into_iter().flatten() {
            if let Ok(rows) = tombstones(&dir.join(".creator")) {
                if !rows.is_empty() {
                    ids.entry(id.clone()).or_default().extend(rows.into_iter().map(|row| row.conversation_id));
                }
            }
        }
    }
    ids
}
fn projectless(row: &Json) -> bool {
    let b = row.get("projectlessTaskBinding");
    b.get("managed").bool()
        && b.get("workspaceId")
            .string()
            .is_some_and(|s| !s.trim().is_empty())
        && b.get("conversationId")
            .string()
            .is_some_and(|s| !s.trim().is_empty())
}
pub fn delete(ctx: &Context, request: &Request, evidence: &dyn ArchiveEvidence) -> Result<Value> {
    if !validate(request) {
        return Err(Error::new(
            400,
            "archive_delete_invalid",
            "archive_delete_invalid",
        ));
    }
    let refs = request
        .conversation_ids
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>();
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    let mut queue_roots = BTreeMap::<String, Value>::new();
    for reference in refs {
        let result = (|| -> Result<()> {
            let reservation =
                evidence.reserve(ctx, &reference.workspace_id, &reference.conversation_id)?;
            crate::conversations::with_archive_rows(
                ctx,
                &reference.workspace_id,
                |source, creator| {
                    let manifest = census::manifest(ctx, &reference.workspace_id)?;
                    ctx.projects
                        .authorize_workspace(&manifest, "workspace.delete")
                        .map_err(|_| refusal("forbidden"))?;
                    queue_roots.insert(reference.workspace_id.clone(), manifest.clone());
                    let doc: Json = serde_json::from_str(source)?;
                    let rows = doc.get("conversations").array();
                    if !doc.get("workspaceId").eq(&reference.workspace_id)
                        || rows
                            .iter()
                            .any(|r| !r.get("workspaceId").eq(&reference.workspace_id))
                    {
                        return Err(refusal("changed"));
                    }
                    let row = rows
                        .iter()
                        .find(|r| r.get("id").eq(&reference.conversation_id));
                    let mut scopes = BTreeSet::new();
                    if row.is_some_and(|r| r.get("archiveRecord").get("originProjectless").bool()) {
                        scopes.insert(PROJECTLESS_SCOPE.to_string());
                    } else {
                        scopes.insert(
                            row.and_then(|r| {
                                r.get("archiveRecord").get("originWorkspaceId").text()
                            })
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| reference.workspace_id.clone()),
                        );
                        if rows.iter().any(projectless) {
                            scopes.insert(PROJECTLESS_SCOPE.into());
                        }
                    }
                    let existing = tombstones(creator)?;
                    if let Some(tombstone) = existing
                        .iter()
                        .find(|r| r.conversation_id == reference.conversation_id)
                    {
                        if tombstone.project_id != request.project_id
                            && !scopes.contains(&request.project_id)
                        {
                            return Err(refusal("changed"));
                        }
                        return Ok(());
                    }
                    let Some(row) = row.filter(|r| {
                        r.get("archived").bool()
                            && matches!(r.get("deletedAt"), Json::Null)
                            && scopes.contains(&request.project_id)
                    }) else {
                        return Err(refusal("changed"));
                    };
                    let active = evidence.active_conversation_ids(ctx, &manifest)?;
                    let queued = evidence.queued_conversation_ids(
                        ctx,
                        &manifest,
                        std::slice::from_ref(&reference.conversation_id),
                    )?;
                    if active
                        .iter()
                        .any(|s| crate::messages::normalize_id(s) == reference.conversation_id)
                        || queued.contains(&reference.conversation_id)
                    {
                        return Err(refusal("running"));
                    }
                    reservation.check_current()?;
                    let registry = creator.parent().ok_or_else(|| refusal("error"))?;
                    let record = Tombstone {
                        conversation_id: reference.conversation_id.clone(),
                        project_id: request.project_id.clone(),
                        deleted_at: ctx.now()?,
                        run_ids: row
                            .get("lastRunId")
                            .text()
                            .filter(|s| !s.is_empty())
                            .into_iter()
                            .collect(),
                    };
                    codevalanche_projects::registry::record_conversation_deletion(
                        &ctx.projects, registry, &reference.workspace_id, record,
                        || reservation.check_current().is_ok(),
                    )?;
                    Ok(())
                },
            )
        })();
        match result {
            Ok(()) => deleted.push(reference),
            Err(e) => {
                let reason = if matches!(e.code.as_str(), "changed" | "running" | "forbidden") {
                    e.code.as_str()
                } else if e.status == 403 {
                    "forbidden"
                } else {
                    "error"
                };
                failed.push(json!({"workspaceId":reference.workspace_id,"conversationId":reference.conversation_id,"reason":reason}));
            }
        }
    }
    // Delete is permanent (Maintainer, 13 Nov 2026): each tombstoned conversation's
    // content is erased too, outside the summary lock. Best effort per row.
    for reference in &deleted {
        let _ = super::erase::erase_content(ctx, &reference.workspace_id, &reference.conversation_id);
        evidence.erased(ctx, &reference.workspace_id, &reference.conversation_id);
    }
    // Best effort after every tombstone has committed, outside admission/summary locks.
    for (wid, manifest) in queue_roots {
        let registry = ctx.projects.workspace_dir(&wid)?;
        if let Ok(rows) = tombstones(&registry.join(".creator")) {
            for row in rows {
                let _ = evidence.remove_purged_queue(ctx, &manifest, &row.conversation_id);
            }
        }
    }
    Ok(json!({"ok":true,"deleted":deleted,"failed":failed}))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every chat Studio can delete leaves a tombstone that is read back; one unit more is not a chat's.
    #[test]
    fn a_tombstone_is_read_up_to_the_limit_of_a_conversation_id() {
        let folder = tempfile::tempdir().unwrap();
        let creator = folder.path().canonicalize().unwrap();
        let read = |id: &str| {
            let rows = json!([{"conversationId": id, "projectId": "p", "deletedAt": "2026-12-27T10:00:00.000Z", "runIds": []}]);
            std::fs::write(creator.join("archive-deletions.json"), rows.to_string()).unwrap();
            tombstones(&creator)
        };
        let longest = "🙂".repeat(wire::CHAT_UTF16 / 2);
        assert_eq!(read(&longest).unwrap()[0].conversation_id, longest);
        assert!(read(&format!("{longest}a")).is_err());
        assert!(read("").is_err());
    }
}

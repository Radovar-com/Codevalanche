//! Code-preserving project deletion with link-free staging and durable internal deletion intent.
use super::*;
use crate::files::owners::CopyClaim;
use sha2::{Digest, Sha256};
fn hash(s: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(s.as_ref()))
}
/// In the profile: the chats of projects whose own data was deleted, by
/// account and project. Ids only: no title, no text.
const DELETED_CHATS: &str = "deleted-project-chats.json";
const DELETED_CHATS_FORMAT: &str = "codevalanche.desktop.deleted_project_chats.v1";

fn stored_deleted_chats(path: &Path) -> Option<Value> {
    fs::metadata(path)
        .ok()
        .filter(|meta| meta.is_file() && meta.len() <= 32 * 1024 * 1024)
        .and_then(|_| disk::read_json(path).ok())
        .filter(|doc| doc["format"] == DELETED_CHATS_FORMAT && doc["tenants"].is_object())
}
fn deleted_chats_document(ctx: &ProjectsContext) -> Value {
    stored_deleted_chats(&ctx.profile_dir.join(DELETED_CHATS))
        .unwrap_or_else(|| json!({"format": DELETED_CHATS_FORMAT, "tenants": {}}))
}
/// Ș6 (28 Nov 2026): a list this build cannot read (damaged, past its size, written by a newer
/// build) is moved aside before a new one is written, as `harness-choices.json` does. Before, it
/// was read as empty and the next Remove project wrote over it with its own chats only, so the
/// chats of every project removed earlier were never cleaned up elsewhere. `false`: it could not
/// be moved, so nothing is written over it.
fn set_aside_unreadable_deleted_chats(path: &Path) -> bool {
    if fs::symlink_metadata(path).is_err() || stored_deleted_chats(path).is_some() {
        return true;
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let aside = path.with_file_name(format!("{DELETED_CHATS}.corrupt-{}-{}", now.as_millis(), std::process::id()));
    fs::rename(path, aside).is_ok()
}

/// Remove project deletes the project's own data folder, and with it the
/// only list of its chats (Maintainer, 24 Nov 2026). What other owners keep of
/// those chats is found by project and chat id: the agent journal's text, the
/// session files of Claude Code and Codex. So the ids are written to the
/// profile before the folder goes: the chats still listed, and the ones
/// already deleted (their tombstones). Best effort: a list that cannot be
/// written never refuses the deletion.
fn remember_chats(ctx: &ProjectsContext, id: &str, creator: &Path, listed: &[String]) {
    let mut chats: BTreeSet<String> = listed.iter().filter(|chat| !chat.is_empty()).cloned().collect();
    let tombstones = creator.join("archive-deletions.json");
    if fs::symlink_metadata(&tombstones).is_ok_and(|meta| meta.is_file() && meta.len() <= 32 * 1024 * 1024) {
        if let Ok(Value::Array(rows)) = disk::read_json(&tombstones) {
            chats.extend(rows.iter().filter_map(|row| row["conversationId"].as_str()).filter(|chat| !chat.is_empty()).map(str::to_owned));
        }
    }
    if chats.is_empty() || ctx.tenant_id.is_empty() {
        return;
    }
    let path = ctx.profile_dir.join(DELETED_CHATS);
    if !set_aside_unreadable_deleted_chats(&path) {
        return;
    }
    let mut doc = deleted_chats_document(ctx);
    let project = &mut doc["tenants"][&ctx.tenant_id][id];
    chats.extend(project.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned));
    *project = json!(chats);
    let _ = fs::create_dir_all(&ctx.profile_dir);
    let _ = disk::write_json(&path, &doc);
}

/// The same for a project folder the app's routes cannot see (an account no
/// longer signed in, an old test profile): a maintenance tool calls this with
/// the project's `.creator` folder before it deletes the folder itself, then
/// runs the same pass the app runs after Remove project. The chats listed in
/// `conversations.json` and the tombstones are kept. Answers how many ids
/// the project now has in the list.
pub fn remember_project_chats(ctx: &ProjectsContext, id: &str, creator: &Path) -> usize {
    let mut listed = Vec::new();
    let file = creator.join("conversations.json");
    if fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file() && meta.len() <= 32 * 1024 * 1024) {
        if let Ok(doc) = disk::read_json(&file) {
            listed.extend(doc["conversations"].as_array().into_iter().flatten().filter_map(|row| row["id"].as_str()).map(str::to_owned));
        }
    }
    remember_chats(ctx, id, creator, &listed);
    deleted_project_chats(ctx).get(id).map_or(0, BTreeSet::len)
}

/// The chats of this account's deleted projects that still wait for their
/// other owners (see [`remember_chats`]), by project.
pub fn deleted_project_chats(ctx: &ProjectsContext) -> BTreeMap<String, BTreeSet<String>> {
    let doc = deleted_chats_document(ctx);
    doc["tenants"][&ctx.tenant_id]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(project, chats)| {
            (project.clone(), chats.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect::<BTreeSet<_>>())
        })
        .filter(|(_, chats)| !chats.is_empty())
        .collect()
}

/// Its chats have been handled everywhere: the project leaves the list.
/// `false` when it was not listed.
pub fn forget_deleted_project(ctx: &ProjectsContext, id: &str) -> ProjectsResult<bool> {
    let _guard = crate::files::mutation_lock();
    let mut doc = deleted_chats_document(ctx);
    let Some(projects) = doc["tenants"][&ctx.tenant_id].as_object_mut() else { return Ok(false) };
    if projects.remove(id).is_none() {
        return Ok(false);
    }
    if projects.is_empty() {
        doc["tenants"].as_object_mut().unwrap().remove(&ctx.tenant_id);
    }
    let path = ctx.profile_dir.join(DELETED_CHATS);
    if doc["tenants"].as_object().is_some_and(serde_json::Map::is_empty) {
        fs::remove_file(&path)?;
    } else {
        disk::write_json(&path, &doc)?;
    }
    Ok(true)
}

fn refusal(reason: &str, detail: &str, paths: &[PathBuf]) -> ProjectsError {
    let mut e = error(
        match reason {
            "not_found" => 404,
            "forbidden" => 403,
            "error" => 500,
            _ => 409,
        },
        &format!("project_delete_{reason}"),
        detail,
    );
    e.details = Some(json!({"paths":paths.iter().map(|p|path_text(p)).collect::<Vec<_>>()}));
    e
}
use codevalanche_platform::paths::is_link_or_reparse as link;
fn scan(p: &Path) -> ProjectsResult<()> {
    let m = fs::symlink_metadata(p)?;
    if link(&m) {
        return Err(refusal(
            "links_present",
            "project_delete_links_present",
            &[p.into()],
        ));
    }
    if m.is_dir() {
        for e in fs::read_dir(p)? {
            scan(&e?.path())?;
        }
    }
    Ok(())
}
fn remove(p: &Path) -> ProjectsResult<()> {
    let m = fs::symlink_metadata(p)?;
    if link(&m) {
        return Err(refusal(
            "links_present",
            "project_delete_links_present",
            &[p.into()],
        ));
    }
    if m.is_dir() {
        for e in fs::read_dir(p)? {
            remove(&e?.path())?;
        }
        fs::remove_dir(p)?;
    } else if m.is_file() {
        fs::remove_file(p)?;
    } else {
        return Err(refusal(
            "unsafe_path",
            "project_delete_target_kind_changed",
            &[p.into()],
        ));
    }
    Ok(())
}
fn verify(p: &Path, base: &Path, code: &Path, internal_metadata: bool) -> ProjectsResult<bool> {
    if !p.exists() {
        return Ok(false);
    }
    if p == base || !p.starts_with(base) {
        return Err(refusal(
            "unsafe_path",
            "project_delete_target_outside_app_data",
            &[p.into()],
        ));
    }
    if code.starts_with(p) || (!internal_metadata && p.starts_with(code)) {
        return Err(refusal(
            "unsafe_path",
            "project_delete_target_contains_code",
            &[p.into()],
        ));
    }
    disk::assert_physical_directory(p.parent().unwrap())?;
    scan(p)?;
    Ok(true)
}
fn profile_targets(ctx: &ProjectsContext, id: &str) -> Vec<PathBuf> {
    let mut t = vec![ctx
        .profile_dir
        .join("webview2")
        .join(format!("user-browser-{}", &hash(id)[..16]))];
    for prefix in ["codevalanche", "creator"] {
        t.push(
            ctx.profile_dir
                .join("context-os/conversation-turn-ledgers-v1")
                .join(hash(format!(
                    "{prefix}-conversation-turn-tenant-v1:{}",
                    ctx.tenant_id
                )))
                .join(hash(format!(
                    "{prefix}-conversation-turn-workspace-v1:{id}"
                ))),
        );
    }
    t.push(
        ctx.profile_dir
            .join("control-plane/studio-approvals")
            .join(format!(
                "{}.json",
                hash(format!("{}\0{}\0{id}", ctx.tenant_id, ctx.owner_id))
            )),
    );
    t
}
fn marker(ctx: &ProjectsContext, id: &str, deleted: bool) -> ProjectsResult<()> {
    let d = ctx.workspace_dir(id)?;
    let p = disk::checked_path(&d, "registry-removed.json", true)?;
    let mut m = if p.exists() {
        let m = disk::read_json(&p)?;
        if text(&m, "workspaceId") != id || text(&m, "tenantId") != ctx.tenant_id {
            return Err(refusal(
                "unsafe_path",
                "project_delete_marker_identity_mismatch",
                &[p],
            ));
        }
        m
    } else {
        json!({"workspaceId":id,"tenantId":ctx.tenant_id,"removedAt":ctx.timestamp()?,"removedBy":ctx.owner_id,"note":"Project files are preserved on disk. Delete this file to restore the project in Codevalanche."})
    };
    if deleted {
        m["appDataDeletedAt"] = m
            .get("appDataDeletedAt")
            .cloned()
            .unwrap_or(json!(ctx.timestamp()?));
        m["note"] = json!(
            "Codevalanche deleted this project's conversations, archive and app data. The code in this folder was kept."
        );
    }
    disk::write_json(&p, &m)
}
fn finish_profile(
    ctx: &ProjectsContext,
    id: &str,
    code: &Path,
    warnings: &mut Vec<Value>,
) -> ProjectsResult<Vec<Value>> {
    let mut deleted = vec![];
    for target in profile_targets(ctx, id) {
        if target.extension().is_some_and(|e| e == "json")
            && target.with_extension("json.lock").exists()
        {
            warnings.push(json!("approvals_locked"));
            continue;
        }
        if verify(&target, &ctx.profile_dir, code, false)? {
            remove(&target)?;
            deleted.push(json!(path_text(&target)));
        }
    }
    for name in ["browser-history.json", "browser-downloads.json"] {
        let p = ctx.profile_dir.join(name);
        if !p.exists() {
            if disk::write_json(&p, &json!([])).is_err() {
                warnings.push(json!("browser_rows_kept"));
            }
            continue;
        }
        match disk::read_json(&p) {
            Ok(Value::Array(rows)) => {
                let rows = rows
                    .into_iter()
                    .filter(|r| text(r, "workspaceId") != id)
                    .collect::<Vec<_>>();
                if disk::write_json(&p, &json!(rows)).is_err() {
                    warnings.push(json!("browser_rows_kept"));
                }
            }
            _ => warnings.push(json!("browser_rows_kept")),
        }
    }
    Ok(deleted)
}
fn staged(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Vec<PathBuf>> {
    let mut found = vec![];
    let tenant = ctx.tenant_root()?;
    if tenant.exists() {
        for e in fs::read_dir(&tenant)? {
            let e = e?;
            if e.file_name()
                .to_string_lossy()
                .starts_with(&format!(".deleting-{id}-"))
            {
                found.push(e.path());
            }
        }
    }
    Ok(found)
}
fn lifecycle_scope(
    id: &str,
    metadata_root: &Path,
    code_roots: Vec<PathBuf>,
    metadata_dir: Option<&Path>,
) -> ProjectsResult<ProjectLifecycleScope> {
    let mut conversation_ids = BTreeSet::from(["default".to_string()]);
    if let Some(metadata) = metadata_dir {
        let p = metadata.join("conversations.json");
        if p.exists() {
            let m = fs::symlink_metadata(&p)?;
            if link(&m) || !m.is_file() || m.len() > 32 * 1024 * 1024 {
                return Err(refusal(
                    "unsafe_path",
                    "project_delete_metadata_unreadable",
                    &[p],
                ));
            }
            let source = fs::read(&p)?;
            if !source.iter().all(u8::is_ascii_whitespace) {
                let v: Value = serde_json::from_slice(&source)?;
                for row in v["conversations"].as_array().into_iter().flatten() {
                    if let Some(id) = row["id"].as_str().filter(|s| !s.is_empty()) {
                        conversation_ids.insert(id.into());
                    }
                }
            }
        }
    }
    Ok(ProjectLifecycleScope {
        workspace_id: id.into(),
        metadata_root: metadata_root.into(),
        code_roots,
        conversation_ids: conversation_ids.into_iter().collect(),
    })
}
/// `registry` is the caller's hold on the registry lock. The deletion keeps it
/// only until the project is marked as being deleted (DRUM-ZI-28n): creating or
/// changing other projects no longer waits for the rest of the deletion, and a
/// change of this project is refused meanwhile ([`refuse_while_deleted`]).
pub fn delete(
    ctx: &ProjectsContext,
    id: &str,
    automation: &dyn ProjectAutomationService,
    lifecycle: &dyn ProjectLifecycleService,
    registry: std::sync::MutexGuard<'static, ()>,
) -> ProjectsResult<Value> {
    delete_with_requirement(ctx, id, automation, lifecycle, false, registry)
}
pub fn delete_removed(ctx: &ProjectsContext, id: &str, automation: &dyn ProjectAutomationService, lifecycle: &dyn ProjectLifecycleService, registry: std::sync::MutexGuard<'static, ()>) -> ProjectsResult<Value> {
    delete_with_requirement(ctx, id, automation, lifecycle, true, registry)
}
fn require_removed(registry: &Path) -> ProjectsResult<()> {
    let marker = disk::checked_path(registry, "registry-removed.json", false)?;
    let intent = disk::checked_path(registry, "registry-deletion-intent.json", false)?;
    if !marker.is_file() && !intent.is_file() { return Err(refusal("not_removed", "project_delete_not_removed", &[])); }
    Ok(())
}
/// Projects whose deletion is under way. A scan of every project (the
/// notifications) passes them by instead of waiting for them, and a change of
/// one is refused (DRUM-ZI-28n). Marked and checked under the registry lock.
fn deleting() -> std::sync::MutexGuard<'static, std::collections::BTreeSet<(String, String)>> {
    static DELETING: std::sync::OnceLock<std::sync::Mutex<std::collections::BTreeSet<(String, String)>>> =
        std::sync::OnceLock::new();
    DELETING.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}
struct Deleting((String, String));
impl Drop for Deleting {
    fn drop(&mut self) {
        deleting().remove(&self.0);
    }
}
pub fn is_being_deleted(ctx: &ProjectsContext, id: &str) -> bool {
    deleting().contains(&(ctx.tenant_id.clone(), id.to_owned()))
}
/// For a registry change of one project, under the registry lock.
pub fn refuse_while_deleted(ctx: &ProjectsContext, id: &str) -> ProjectsResult<()> {
    if is_being_deleted(ctx, id) {
        return Err(refusal("running", "project_delete_running", &[]));
    }
    Ok(())
}
/// A copy of this project being made ends first (N13). Waited for before the registry lock, so the
/// other projects do not wait too.
pub(super) fn wait_for_copies(id: Option<&str>) {
    drop(id.map(|id| CopyClaim::take([CopyClaim::project(id)])));
}
pub(super) fn lock_after_copies(id: &str) -> ProjectsResult<std::sync::MutexGuard<'static, ()>> {
    wait_for_copies(Some(id));
    super::REGISTRY_LOCK.lock().map_err(|_| super::lock_unavailable())
}
fn delete_with_requirement(ctx: &ProjectsContext, id: &str, automation: &dyn ProjectAutomationService, lifecycle: &dyn ProjectLifecycleService, removed_only: bool, registry: std::sync::MutexGuard<'static, ()>) -> ProjectsResult<Value> {
    refuse_while_deleted(ctx, id)?;
    // 28 Nov 2026: one deletion held the app 54 s; each step's time goes to the slow-answer line.
    let mut laps = crate::answer_steps::Laps::start();
    // Before any lock: a run interrupted by a restart (or parked on a usage
    // limit) has no process left and would block this deletion forever. Only a
    // caller allowed to delete this project may end them.
    if let Ok(manifest) = super::read_manifest_raw(ctx, id) {
        if ctx.authorize_workspace(&manifest, "workspace.delete").is_ok() {
            let mut roots = vec![];
            if let Some(root) = manifest["rootDir"].as_str().filter(|s| !s.is_empty()) {
                roots.push(PathBuf::from(root));
            }
            lifecycle.settle_stranded_runs(ctx, id, &roots);
            if removed_only && deletion_requested(ctx, id) {
                lifecycle.stop_project_runs(ctx, id);
            }
        }
    }
    laps.lap("settle_runs");
    // Lock order is registry -> the claim of copies being made -> shared Files mutation owner -> compatible workspace lease.
    // All metadata below is raw: calling durability/ctx.manifest while holding Files would recurse.
    // Only this project's share of the owner (DRUM-ZI-28n): other projects and
    // the notifications read on while this one is deleted.
    let _copies = CopyClaim::take([CopyClaim::project(id)]);
    let _files_guard = crate::files::project_mutation_lock(id);
    let key = (ctx.tenant_id.clone(), id.to_owned());
    deleting().insert(key.clone());
    let _deleting = Deleting(key);
    drop(registry);
    laps.lap("files_lock");
    let registry = ctx.workspace_dir(id)?;
    if removed_only && registry.exists() { require_removed(&registry)?; }
    if !registry.exists() {
        let leftovers = staged(ctx, id)?;
        if leftovers.is_empty() {
            return Err(refusal("not_found", "project_delete_not_found", &[]));
        }
        let root = leftovers.first().unwrap();
        let metadata = root.join(".creator");
        let lease = if metadata.is_dir() {
            Some(crate::files::lease::DirectoryLease::workspace_at_metadata(
                ctx, &metadata,
            )?)
        } else {
            None
        };
        for target in &leftovers {
            scan(target)?;
        }
        automation.prepare_project_deletion(ctx, &[])?;
        let scope = lifecycle_scope(id, root, vec![], Some(&metadata))?;
        let quiescence = lifecycle.quiesce_project(ctx, &scope)?;
        quiescence.check_current()?;
        remember_chats(ctx, id, &metadata, &scope.conversation_ids);
        let mut warnings = vec![];
        let mut deleted = finish_profile(ctx, id, &registry, &mut warnings)?;
        if let Some(lease) = lease {
            lease.finish()?;
        }
        for target in leftovers {
            quiescence.check_current()?;
            remove(&target)?;
            deleted.push(json!(path_text(&target)));
        }
        if automation.retire_project_authorities(ctx, &[]).is_err() {
            warnings.push(json!("automation_schedule_kept"));
        }
        lifecycle.project_deleted(ctx, id);
        return Ok(
            json!({"ok":true,"result":{"ok":true,"workspaceId":id,"kind":"adopted","codeFolder":null,"deleted":deleted,"kept":[],"warnings":warnings,"alreadyDeleted":true}}),
        );
    }
    physical(&registry)?;
    let intent_path = disk::checked_path(&registry, "registry-deletion-intent.json", false)?;
    let manifest_path = metadata_file(&registry, "workspace.json", false)?;
    if !manifest_path.exists() {
        return recover(ctx, id, &registry, &intent_path, automation, lifecycle);
    }
    let raw = fs::read(&manifest_path)?;
    if raw.len() > 1024 * 1024 {
        return Err(refusal(
            "unsafe_path",
            "project_delete_metadata_unreadable",
            &[manifest_path],
        ));
    }
    let manifest: Value = serde_json::from_slice(&raw)?;
    if text(&manifest, "id") != id || text(&manifest, "tenantId") != ctx.tenant_id {
        return Err(refusal("error", "project_delete_identity_mismatch", &[]));
    }
    ctx.authorize_workspace(&manifest, "workspace.delete")?;
    let mut lease = crate::files::lease::DirectoryLease::workspace_at(ctx, &registry)?;
    let pointer = pointer(ctx, id)?;
    let adopted = pointer.is_some();
    let code = pointer
        .as_ref()
        .map(|p| PathBuf::from(text(p, "rootDir")))
        .unwrap_or(registry.clone());
    if adopted {
        for e in fs::read_dir(&registry)? {
            let e = e?;
            let name = e.file_name().to_string_lossy().into_owned();
            let t = e.file_type()?;
            if !(name == ".creator" && t.is_dir()
                || name.starts_with("registry-") && name.ends_with(".json") && t.is_file())
            {
                return Err(refusal(
                    "unsafe_path",
                    "project_delete_unexpected_registry_content",
                    &[e.path()],
                ));
            }
        }
    }
    let code_roots = vec![code.clone(), PathBuf::from(text(&manifest, "rootDir"))];
    laps.lap("read_project");
    automation.prepare_project_deletion(ctx, &code_roots)?;
    laps.lap("prepare_automations");
    let target = if adopted {
        registry.clone()
    } else {
        registry.join(".creator")
    };
    verify(&target, &ctx.storage_root, &code, !adopted)?;
    let mut warnings = vec![];
    let mut targets = vec![];
    for p in profile_targets(ctx, id) {
        if p.extension().is_some_and(|e| e == "json") && p.with_extension("json.lock").exists() {
            warnings.push(json!("approvals_locked"));
            continue;
        }
        if verify(&p, &ctx.profile_dir, &code, false)? {
            targets.push(p)
        }
    }
    let leftovers = staged(ctx, id)?;
    for p in &leftovers {
        scan(p)?;
    }
    let stage = if adopted {
        ctx.tenant_root()?.join(format!(
            ".deleting-{id}-{}",
            &uuid::Uuid::new_v4().to_string()[..8]
        ))
    } else {
        registry.join(format!(
            ".creator.deleting-{}",
            &uuid::Uuid::new_v4().to_string()[..8]
        ))
    };
    laps.lap("check_folders");
    let scope = lifecycle_scope(
        id,
        &registry,
        code_roots.clone(),
        Some(&registry.join(".creator")),
    )?;
    let quiescence = lifecycle.quiesce_project(ctx, &scope)?;
    quiescence.check_current()?;
    laps.lap("quiesce_project");
    if removed_only { require_removed(&registry)?; }
    remember_chats(ctx, id, &registry.join(".creator"), &scope.conversation_ids);
    let lease_from = fs::canonicalize(&target)?;
    lease.prepare_relocation()?;
    quiescence.check_current()?;
    // Z2 (3 Dec 2026): what this attempt wrote before the move aside, so a
    // refused move (a file open in the folder) can take it back.
    let marker_path = disk::checked_path(&registry, "registry-removed.json", false)?;
    let marker_was_there = marker_path.exists();
    if !adopted {
        marker(ctx, id, false)?;
        let intent = json!({"v":1,"tenantId":ctx.tenant_id,"workspaceId":id,"kind":"in_app_data","createdAt":ctx.timestamp()?,"requestedBy":ctx.owner_id,"registryDir":path_text(&registry),"metadataDir":path_text(&target),"stagedPath":path_text(&stage),"codeFolders":[path_text(&code)],"manifestSha256":hash(&raw),"name":manifest["name"],"resource":{"tenantId":ctx.tenant_id,"ownerId":manifest["ownerId"],"id":id,"projectContextId":manifest.get("projectContextId").cloned().unwrap_or(Value::Null)}});
        disk::write_json(&intent_path, &intent)?;
    }
    if fs::rename(&target, &stage).is_err() {
        // On Windows a folder with a file held open in it (an editor, the
        // antivirus, a terminal) cannot be moved. Nothing was deleted, so the
        // project stays as it was: no deletion under way, and not removed from
        // the list unless the person had removed it before.
        if !adopted {
            let _ = fs::remove_file(&intent_path);
            if !marker_was_there {
                let _ = fs::remove_file(&marker_path);
            }
        }
        return Err(refusal("busy", "app_data_busy", &[target.clone()]));
    }
    lease.rebase_after_rename(&lease_from, &fs::canonicalize(&stage)?)?;
    laps.lap("move_aside");
    quiescence.check_current()?;
    if !adopted {
        marker(ctx, id, true)?;
        let mut intent = disk::read_json(&intent_path)?;
        intent["phase"] = json!("removing");
        disk::write_json(&intent_path, &intent)?;
    }
    for p in &targets {
        quiescence.check_current()?;
        remove(p)?;
    }
    lease.finish()?;
    quiescence.check_current()?;
    remove(&stage)?;
    for p in &leftovers {
        remove(p)?;
    }
    laps.lap("remove_files");
    let mut deleted = vec![json!(path_text(&target))];
    deleted.extend(targets.iter().map(|p| json!(path_text(p))));
    deleted.extend(leftovers.iter().map(|p| json!(path_text(p))));
    let mut kept = vec![json!(path_text(&code))];
    if adopted && code.join(".creator").exists() {
        kept.push(json!(path_text(&code.join(".creator"))));
        warnings.push(json!("code_folder_metadata_kept"));
    }
    finish_profile(ctx, id, &code, &mut warnings)?;
    quiescence.check_current()?;
    laps.lap("clean_profile");
    if automation
        .retire_project_authorities(ctx, &code_roots)
        .is_err()
    {
        warnings.push(json!("automation_schedule_kept"));
    }
    laps.lap("retire_automations");
    if !adopted && intent_path.exists() {
        fs::remove_file(intent_path)?;
    }
    lifecycle.project_deleted(ctx, id);
    laps.lap("announce_deleted");
    Ok(
        json!({"ok":true,"result":{"ok":true,"workspaceId":id,"kind":if adopted{"adopted"}else{"in_app_data"},"codeFolder":path_text(&code),"deleted":deleted,"kept":kept,"warnings":warnings,"alreadyDeleted":false}}),
    )
}
fn recover(
    ctx: &ProjectsContext,
    id: &str,
    registry: &Path,
    intent_path: &Path,
    automation: &dyn ProjectAutomationService,
    lifecycle: &dyn ProjectLifecycleService,
) -> ProjectsResult<Value> {
    let code_roots = vec![registry.to_path_buf()];
    automation.prepare_project_deletion(ctx, &code_roots)?;
    let marker_path = disk::checked_path(registry, "registry-removed.json", false)?;
    if !intent_path.exists() {
        if !marker_path.exists() || disk::read_json(&marker_path)?["appDataDeletedAt"].is_null() {
            return Err(refusal("not_found", "project_delete_manifest_missing", &[]));
        }
        let mut warnings = vec![];
        let scope = lifecycle_scope(id, registry, code_roots.clone(), None)?;
        let quiescence = lifecycle.quiesce_project(ctx, &scope)?;
        quiescence.check_current()?;
        let deleted = finish_profile(ctx, id, registry, &mut warnings)?;
        if automation
            .retire_project_authorities(ctx, &code_roots)
            .is_err()
        {
            warnings.push(json!("automation_schedule_kept"));
        }
        return Ok(
            json!({"ok":true,"result":{"ok":true,"workspaceId":id,"kind":"in_app_data","codeFolder":path_text(registry),"deleted":deleted,"kept":[path_text(registry)],"warnings":warnings,"alreadyDeleted":true}}),
        );
    }
    let intent = disk::read_json(intent_path)?;
    let stage = PathBuf::from(text(&intent, "stagedPath"));
    let valid = intent["v"] == 1
        && text(&intent, "kind") == "in_app_data"
        && chrono::DateTime::parse_from_rfc3339(text(&intent, "createdAt")).is_ok()
        && !text(&intent, "requestedBy").is_empty()
        && text(&intent, "manifestSha256").len() == 64
        && text(&intent, "manifestSha256")
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && intent["name"].is_string()
        && text(&intent["resource"], "tenantId") == ctx.tenant_id
        && text(&intent["resource"], "id") == id
        && text(&intent, "tenantId") == ctx.tenant_id
        && text(&intent, "workspaceId") == id
        && !text(&intent["resource"], "ownerId").is_empty()
        && equal_path(Path::new(text(&intent, "registryDir")), registry)
        && equal_path(
            Path::new(text(&intent, "metadataDir")),
            &registry.join(".creator"),
        )
        && intent["codeFolders"].as_array().is_some_and(|a| {
            !a.is_empty()
                && a.iter()
                    .all(|p| p.as_str().is_some_and(|s| Path::new(s).is_absolute()))
        })
        && stage.parent().is_some_and(|p| equal_path(p, registry))
        && stage.file_name().and_then(|s| s.to_str()).is_some_and(|s| {
            regex::Regex::new(r"^\.creator\.deleting-[0-9a-f]{8}$")
                .unwrap()
                .is_match(s)
        });
    if !valid {
        return Err(refusal(
            "unsafe_path",
            "project_delete_intent_identity_mismatch",
            &[intent_path.into()],
        ));
    }
    if stage.exists() {
        scan(&stage)?;
        if text(&intent, "phase") != "removing" {
            let source = fs::read(stage.join("workspace.json"))?;
            if hash(source) != text(&intent, "manifestSha256") {
                return Err(refusal(
                    "unsafe_path",
                    "project_delete_staged_manifest_mismatch",
                    &[stage],
                ));
            }
        }
    }
    let lease = if stage.exists() {
        Some(crate::files::lease::DirectoryLease::workspace_at_metadata(
            ctx, &stage,
        )?)
    } else {
        None
    };
    let scope = lifecycle_scope(id, registry, code_roots.clone(), Some(&stage))?;
    let quiescence = lifecycle.quiesce_project(ctx, &scope)?;
    quiescence.check_current()?;
    ctx.authorize_workspace(&intent["resource"], "workspace.delete")?;
    let mut warnings = vec![];
    let mut deleted = finish_profile(ctx, id, registry, &mut warnings)?;
    marker(ctx, id, true)?;
    let mut intent = intent;
    intent["phase"] = json!("removing");
    disk::write_json(intent_path, &intent)?;
    if let Some(lease) = lease {
        lease.finish()?;
    }
    quiescence.check_current()?;
    if stage.exists() {
        remove(&stage)?;
        deleted.push(json!(path_text(&stage)));
    }
    if automation
        .retire_project_authorities(ctx, &code_roots)
        .is_err()
    {
        warnings.push(json!("automation_schedule_kept"));
    }
    fs::remove_file(intent_path)?;
    Ok(
        json!({"ok":true,"result":{"ok":true,"workspaceId":id,"kind":"in_app_data","codeFolder":path_text(registry),"deleted":deleted,"kept":[path_text(registry)],"warnings":warnings,"alreadyDeleted":true}}),
    )
}

/// In the removal marker: Remove project was asked for, and its data is not deleted yet.
const DELETION_REQUESTED: &str = "deletionRequestedAt";
fn deletion_requested(ctx: &ProjectsContext, id: &str) -> bool {
    ctx.workspace_dir(id)
        .and_then(|registry| disk::read_json(&registry.join("registry-removed.json")))
        .is_ok_and(|m| m.get(DELETION_REQUESTED).is_some())
}
fn requested(id: &str) -> Value {
    json!({"ok":true,"result":{"ok":true,"workspaceId":id,"pending":true}})
}
/// Bug 10 (Maintainer, 5 Dec 2026, 1.1.78.2): Remove project answered only after the whole deletion,
/// 11-25 s on his PC (runs, preview, files). The request is made durable first instead: the
/// project's removal marker (the one Remove from list writes) says its deletion was asked for, so
/// every list leaves it out from this answer on, and a host deletes it on its own thread
/// ([`super::delete_removed_with_services`]). A deletion the app could not finish (closed, a file
/// in use, a conversation still running) stays asked for: [`requested_deletions`] names it again.
pub fn request_deletion(ctx: &ProjectsContext, id: &str, _registry: std::sync::MutexGuard<'static, ()>) -> ProjectsResult<Value> {
    refuse_while_deleted(ctx, id)?;
    let registry = ctx.workspace_dir(id)?;
    if !registry.exists() {
        if staged(ctx, id)?.is_empty() {
            return Err(refusal("not_found", "project_delete_not_found", &[]));
        }
        return Ok(requested(id));
    }
    physical(&registry)?;
    match super::read_manifest_raw(ctx, id) {
        Ok(manifest) => {
            if text(&manifest, "id") != id || text(&manifest, "tenantId") != ctx.tenant_id {
                return Err(refusal("error", "project_delete_identity_mismatch", &[]));
            }
            ctx.authorize_workspace(&manifest, "workspace.delete")?;
        }
        // An interrupted deletion: its intent or its marker is still there.
        Err(_) => require_removed(&registry)?,
    }
    marker(ctx, id, false)?;
    let path = disk::checked_path(&registry, "registry-removed.json", false)?;
    let mut m = disk::read_json(&path)?;
    if m.get(DELETION_REQUESTED).is_none() {
        m[DELETION_REQUESTED] = json!(ctx.timestamp()?);
        disk::write_json(&path, &m)?;
    }
    Ok(requested(id))
}
/// The projects of this account whose deletion was asked for and is not finished: their marker
/// names the request without the app data's deletion, a deletion intent is left, or a folder
/// moved aside for deletion is.
pub fn requested_deletions(ctx: &ProjectsContext) -> Vec<String> {
    let mut found = BTreeSet::new();
    for id in super::ids(ctx).unwrap_or_default() {
        let Ok(registry) = ctx.workspace_dir(&id) else { continue };
        let intent = registry.join("registry-deletion-intent.json");
        let pending = disk::read_json(&registry.join("registry-removed.json"))
            .is_ok_and(|m| m.get(DELETION_REQUESTED).is_some() && m["appDataDeletedAt"].is_null());
        if pending || intent.is_file() {
            found.insert(id);
        }
    }
    let tenant = ctx.tenant_root().ok().and_then(|root| fs::read_dir(root).ok());
    for entry in tenant.into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        // `.deleting-<id>-<8 hex>`: the id is what is between.
        if let Some(id) = name.strip_prefix(".deleting-").and_then(|rest| rest.rsplit_once('-')).map(|(id, _)| id) {
            if ctx.workspace_dir(id).is_ok() {
                found.insert(id.to_owned());
            }
        }
    }
    found.into_iter().collect()
}

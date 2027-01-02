//! Projects whose own folder is not where it was: moved, renamed, deleted, or on a drive that is not
//! connected. What works in a project's folder never gets them ([`list`] leaves them out); the person
//! still sees them, and shows where the folder is now.
use super::*;
use crate::files::reply::Field;

/// The answer with the projects, and with these beside them; with every folder in place, only the projects.
pub(super) fn list_answer(ctx: &ProjectsContext, workspaces: Vec<Value>) -> ProjectsResult<Value> {
    let rows = unavailable(ctx)?;
    Ok(registry_wire::Directory {
        ok: registry_wire::Yes,
        workspaces: workspaces.into_iter().map(registry_wire::ProjectRow).collect(),
        unavailable: (!rows.is_empty()).then(|| rows.into_iter().map(registry_wire::ProjectRow).collect()),
    }.emit())
}

/// The summaries of those projects, each with `folderProblem`, the engine's own refusal of its folder.
/// Reads only the projects [`list`] has just marked, so a list with every folder in place costs nothing more.
fn unavailable(ctx: &ProjectsContext) -> ProjectsResult<Vec<Value>> {
    let mut rows = vec![];
    for id in ids(ctx)? {
        if removed(ctx, &id).unwrap_or(true) || is_being_deleted(ctx, &id) {
            continue;
        }
        // One project that cannot be read says nothing about the others.
        if let Ok(Some(row)) = unavailable_row(ctx, &id) {
            rows.push(row);
        }
    }
    rows.sort_by(|a, b| text(b, "updatedAt").cmp(text(a, "updatedAt")));
    Ok(rows)
}

/// The link of project `id`, or none when it is lost: the file is gone, or its words name no folder
/// any more. A file the system would not open is no lost link, and stays an error.
pub(super) fn readable_link(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
    match pointer(ctx, id) {
        Err(e) if matches!(e.code.as_str(), "invalid_json" | "invalid_workspace_pointer" | "invalid_workspace_identity") => Ok(None),
        link => link,
    }
}

/// Whether `root` is the folder a listed project had before its link was lost. Nothing proves it is
/// the same folder, so the person links it from the list; a second project made of it would keep it
/// from the first, with its conversations.
pub(super) fn is_place_of_lost_project(ctx: &ProjectsContext, root: &Path, except: Option<&str>) -> ProjectsResult<bool> {
    for id in ids(ctx)? {
        if except == Some(id.as_str()) || removed(ctx, &id).unwrap_or(true) || is_being_deleted(ctx, &id) || !matches!(readable_link(ctx, &id), Ok(None)) {
            continue;
        }
        let registry = ctx.workspace_dir(&id)?;
        let record = metadata_file(&registry, "workspace.json", false).and_then(|path| disk::read_json(&path));
        if record.is_ok_and(|record| {
            text(&record, "id") == id
                && published(&record)
                && equal_path(Path::new(text(&record, "rootDir")), root)
                && identity::names_another_folder(&record, &id, &registry)
                && ctx.authorize_workspace(&record, "workspace.read").is_ok()
        }) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A link nobody can read is kept beside the one written in its place.
fn set_aside_damaged_link(ctx: &ProjectsContext, id: &str, registry: &Path) -> ProjectsResult<()> {
    if pointer(ctx, id).is_ok() {
        return Ok(());
    }
    let link = metadata_file(registry, "workspace-root.json", true)?;
    let aside = link.with_file_name(format!("workspace-root.json.corrupt-{}-{}", ctx.timestamp_millis()?, std::process::id()));
    Ok(fs::rename(link, aside)?)
}

fn unavailable_row(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
    let registry = ctx.workspace_dir(id)?;
    let marked = ["registry-missing.json", "registry-unreadable.json"]
        .iter()
        .any(|name| metadata_file(&registry, name, false).is_ok_and(|path| path.exists()));
    if !marked {
        return Ok(None);
    }
    let link = readable_link(ctx, id)?;
    let manifest = disk::read_json(&metadata_file(&registry, "workspace.json", false)?)?;
    let problem = match link {
        Some(link) => match identity::verify(Path::new(text(&link, "rootDir")), Some(&link["rootIdentity"])) {
            Err(e) if matches!(e.code.as_str(), "folder_unavailable" | "folder_replaced") => e.code,
            _ => return Ok(None),
        },
        None if identity::names_another_folder(&manifest, id, &registry) => "folder_unavailable".into(),
        None => return Ok(None),
    };
    if text(&manifest, "id") != id || !published(&manifest) {
        return Ok(None);
    }
    ctx.authorize_workspace(&manifest, "workspace.read")?;
    let mut row = summary(&manifest);
    if text(&manifest, "ownerId") != ctx.owner_id {
        if let Some(row) = row.as_object_mut() {
            row.remove("coordinatorSummary");
        }
    }
    row["folderProblem"] = json!(problem);
    Ok(Some(row))
}

/// The person showed where the folder of project `id` is now. The same folder is taken at once, whatever
/// its name. Any other one (a copy, a backup put back, the project on another disk) is taken only with
/// the person's yes for exactly that folder: the refusal carries `confirmFolder`, which the yes sends
/// back. A folder of another project is refused, and no project is made for any of them.
pub(super) fn choose_new_place(ctx: &ProjectsContext, id: &str, root: &Path, confirmed: Option<&str>) -> ProjectsResult<Value> {
    let registry = ctx.workspace_dir(id)?;
    let manifest = disk::read_json(&metadata_file(&registry, "workspace.json", false)?)?;
    ctx.authorize_workspace(&manifest, "workspace.edit")?;
    if let Some(found) = creation::restore(ctx, root, Some(id))? {
        return Ok(found);
    }
    link_other_folder(ctx, id, &registry, &manifest, root, confirmed)
}

fn link_other_folder(
    ctx: &ProjectsContext, id: &str, registry: &Path, manifest: &Value, root: &Path, confirmed: Option<&str>,
) -> ProjectsResult<Value> {
    let chosen = identity::capture(root)?;
    let replaced = || error(409, "folder_replaced", identity::REPLACED);
    // A project that lives in the app's own storage, or one never bound to a folder's identity, has none to change.
    // One whose link is lost still says in its record which folder it had, with no identity to know it by.
    let known = match readable_link(ctx, id)? {
        None if identity::names_another_folder(manifest, id, registry) => json!({"rootDir":manifest["rootDir"],"rootIdentity":null}),
        known => known.filter(|known| known["schemaVersion"] == 2).ok_or_else(replaced)?,
    };
    if text(manifest, "id") != id || is_being_deleted(ctx, id) || registry.starts_with(root) {
        return Err(replaced());
    }
    let old_root = PathBuf::from(text(&known, "rootDir"));
    // Two folders of one project would share its conversations: while its own is there, it stays the one.
    let same_unknown = known["rootIdentity"].is_null() && equal_path(&old_root, root);
    // With no identity to know it by, a folder another project has is not this one's.
    let there = identity::verify(&old_root, Some(&known["rootIdentity"])).ok().filter(|there| {
        !same_unknown && !(known["rootIdentity"].is_null() && belongs_to_other(ctx, id, &old_root, there).unwrap_or(false))
    });
    let in_place = || error(409, "folder_in_place", "folder_in_place");
    if there.is_some() && !known["rootIdentity"].is_null() {
        return Err(in_place());
    }
    if belongs_to_other(ctx, id, root, &chosen)? || (!same_unknown && is_place_of_lost_project(ctx, root, Some(id))?) {
        return Err(error(409, "folder_of_other_project", "This folder belongs to another project. Choose a different folder."));
    }
    // Nothing tells whether the folder in the old place is this project's own: the refusal stays, and only
    // the person can say otherwise. That yes counts while the same folder stands there.
    let shown = confirmation(id, there.as_ref().unwrap_or(&known["rootIdentity"]), root, &chosen);
    if confirmed != Some(shown.as_str()) {
        let refused = if there.is_some() { in_place() } else { replaced() };
        return Err(refused.with_details(json!({"confirmFolder":shown,"folder":path_text(root)})));
    }
    // Undo of earlier turns describes the other folder: a turn or an Undo cut off there would be
    // finished over the files of this one. It goes before the project gets the folder.
    codevalanche_fs_journal::turn::set_aside(root, &ctx.profile_dir, ctx.timestamp_millis()?).map_err(turns_refused)?;
    // The folder shown is the folder linked, also after the wait above.
    if !identity::same_physical(&chosen, &identity::capture(root)?) {
        return Err(replaced());
    }
    set_aside_damaged_link(ctx, id, registry)?;
    let linked = creation::bind(ctx, id, manifest, root, &chosen)?;
    if !equal_path(&old_root, root) {
        adopt_agent_copies(ctx, &linked, &old_root, root);
    }
    creation::clear_markers(registry)?;
    Ok(linked)
}

fn turns_refused(e: codevalanche_fs_journal::FsError) -> ProjectsError {
    if e.code == codevalanche_fs_journal::FsErrorCode::LockBusy {
        error(409, "folder_busy", "An agent is still working in this folder. Try again when it finishes.")
    } else {
        error(503, "folder_turns_unavailable", "folder_turns_unavailable")
    }
}

/// This folder is new at `root`, where another one may have stood: an Undo or a turn that was cut off
/// in that one is never finished over the files of this one. Before the project gets the folder.
pub(super) fn leave_turns_of_others(ctx: &ProjectsContext, root: &Path) -> ProjectsResult<()> {
    codevalanche_fs_journal::turn::set_unfinished_aside(root, &ctx.profile_dir, ctx.timestamp_millis()?).map_err(turns_refused)
}

/// The yes is for one project, the folder it had, and this folder at this place.
fn confirmation(id: &str, had: &Value, root: &Path, chosen: &Value) -> String {
    use sha2::{Digest, Sha256};
    let part = |identity: &Value| ["device", "inode", "birthtimeMs"].map(|key| text(identity, key).to_owned());
    format!("{:x}", Sha256::digest(json!([id, part(had), path_text(root), part(chosen)]).to_string()))
}

/// Whether this is the folder of another project, by its place or by the folder itself.
fn belongs_to_other(ctx: &ProjectsContext, id: &str, root: &Path, chosen: &Value) -> ProjectsResult<bool> {
    for other in ids(ctx)? {
        if other == id || removed(ctx, &other).unwrap_or(false) || is_being_deleted(ctx, &other) {
            continue;
        }
        let registry = ctx.workspace_dir(&other)?;
        // A record that cannot be read names no folder; it must not keep every other project from its own.
        let owns = match pointer(ctx, &other) {
            Ok(Some(known)) => equal_path(Path::new(text(&known, "rootDir")), root) || identity::same_physical(&known["rootIdentity"], chosen),
            Ok(None) => equal_path(&registry, root),
            Err(_) => false,
        };
        if owns {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The same for a folder that is a copy, one copy at a time: `git worktree repair` would also take the
/// checkouts the first folder has elsewhere. Only this project's own agent copies are pointed to the
/// new folder, and only where its record names that very copy.
fn adopt_agent_copies(ctx: &ProjectsContext, manifest: &Value, old_root: &Path, root: &Path) {
    let owned = crate::git::owned_worktree_path(ctx, manifest, "").parent().map(Path::to_path_buf);
    let copies = owned.into_iter().chain([root.join(".creator-worktrees")])
        .filter_map(|parent| fs::read_dir(parent).ok())
        .flat_map(|entries| entries.flatten())
        .map(|entry| entry.path());
    for copy in copies {
        let link = copy.join(".git");
        if !names_repository_in(&link, old_root) {
            continue;
        }
        let Some(name) = fs::read_to_string(&link).ok()
            .and_then(|said| said.trim().replace('\\', "/").rsplit('/').next().map(str::to_owned))
            .filter(|name| !matches!(name.as_str(), "" | "." | "..")) else { continue };
        let record = root.join(".git").join("worktrees").join(name);
        let gitdir = record.join("gitdir");
        let Ok(said) = fs::read_to_string(&gitdir) else { continue };
        let named = PathBuf::from(said.trim());
        // A copy inside the project folder came along with it, and its record still says the old place.
        let here = named.strip_prefix(old_root).map(|inside| root.join(inside)).unwrap_or_else(|_| named.clone());
        if !equal_path(&here, &link) {
            continue;
        }
        let git_path = |path: &Path| path_text(path).replace('\\', "/");
        let taken = fs::write(&gitdir, format!("{}\n", git_path(&link)))
            .and_then(|()| fs::write(&link, format!("gitdir: {}\n", git_path(&record))));
        if let Err(e) = taken {
            eprintln!("[codevalanche] an agent copy could not follow its project to the linked folder: {e}");
        }
    }
}

/// Git keeps the full path between a repository and each agent's own copy, so the copies stop being
/// checkouts once the folder moves. Best effort: a copy that cannot be repaired says so when it is used.
///
/// `git worktree repair` also takes every copy the repository has on record. The record of a project made
/// by copying another one's folder still names the first project's copies, and Git would hand those over.
/// So it runs only when each copy on record belonged to this folder at its old place.
pub(super) fn repair_agent_copies(ctx: &ProjectsContext, manifest: &Value, old_root: &Path, root: &Path) {
    let Ok(records) = fs::read_dir(root.join(".git").join("worktrees")) else { return };
    let another_project = records.flatten()
        .filter_map(|record| fs::read_to_string(record.path().join("gitdir")).ok())
        .map(|file| PathBuf::from(file.trim()))
        .any(|file| file.is_file() && !names_repository_in(&file, old_root) && !names_repository_in(&file, root));
    if another_project {
        return;
    }
    let owned = crate::git::owned_worktree_path(ctx, manifest, "").parent().map(Path::to_path_buf);
    let copies = owned.into_iter().chain([root.join(".creator-worktrees")])
        .filter_map(|parent| fs::read_dir(parent).ok())
        .flat_map(|entries| entries.flatten())
        .map(|entry| entry.path())
        .filter(|copy| names_repository_in(&copy.join(".git"), old_root))
        .map(|copy| path_text(&copy))
        .collect::<Vec<_>>();
    if copies.is_empty() {
        return;
    }
    let args = ["worktree", "repair"].into_iter().chain(copies.iter().map(String::as_str)).collect::<Vec<_>>();
    let _ = crate::git::run(root, &args);
}

/// Whether the `.git` file of a copy names a repository inside `folder`. A copy that cannot be read does not.
fn names_repository_in(file: &Path, folder: &Path) -> bool {
    let comparable = |path: &str| {
        let path = path.replace('\\', "/");
        if cfg!(windows) { path.to_lowercase() } else { path }
    };
    let Ok(said) = fs::read_to_string(file) else { return false };
    let Some(repository) = said.trim().strip_prefix("gitdir:") else { return false };
    let folder = comparable(&path_text(folder));
    comparable(repository.trim()).starts_with(&format!("{}/.git/", folder.trim_end_matches('/')))
}

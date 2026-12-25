//! The shared Files mutation owner: the whole owner or one project's share.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

/// The shared Files mutation owner. [`mutation_lock`] holds it for every
/// project at once; [`project_mutation_lock`] for one project only. The two
/// exclude each other: a whole-owner holder waits for every project holder to
/// leave and the other way around, and two holders of one project exclude each
/// other. Neither is re-entrant.
///
/// DRUM-ZI-28n (Maintainer's log, 28 Nov): one project deletion held the whole owner
/// for 54 s, and every project read (each passes the durability check under
/// this owner) waited behind it: the notifications 11.7 s, the other projects
/// as long. A deletion and a project read now hold only their own project.
#[derive(Default)]
struct Owners {
    whole: bool,
    projects: BTreeMap<String, ProjectUse>,
}

#[derive(Clone, Debug, PartialEq)]
enum ProjectUse {
    Local,
    /// A Git write and the folders it can change; None when unknown.
    Git(Option<Area>),
    /// A file save or an Undo and the folders it can change.
    Files(Area),
    /// A write to one project's own metadata, and that folder.
    Record(Area),
}

impl ProjectUse {
    /// Whether two different projects may do this at the same time. A save
    /// runs beside another project's Git write (a fetch may take 120 s) only
    /// when neither can touch a folder of the other; every other pair with a
    /// save takes turns, as under the whole owner.
    fn beside(&self, other: &Self) -> bool {
        use ProjectUse::*;
        match (self, other) {
            // Worktrees of distinct projects can share Git refs.
            (Git(_), Git(_)) => false,
            (Git(git), Files(area) | Record(area)) | (Files(area) | Record(area), Git(git)) =>
                git.as_ref().is_some_and(|git| git.apart(area)),
            (Files(_), _) | (_, Files(_)) => false,
            (Local | Record(_), _) | (_, Local) => true,
        }
    }
}

/// Resolved folders, each standing for everything below it.
#[derive(Clone, Debug, PartialEq)]
struct Area(Vec<PathBuf>);

impl Area {
    /// The working tree around `root` (a project may be one folder of a
    /// repository) and the Git folder its worktrees share.
    fn git(root: &Path) -> Option<Self> {
        let root = root.canonicalize().ok()?;
        let Some((tree, common)) = repository(&root)? else { return Some(Self(vec![root])) };
        Some(Self(vec![tree, common]))
    }

    fn files(ctx: &crate::ProjectsContext, manifest: &serde_json::Value) -> Option<Self> {
        // The write itself uses the registered folder, not the caller's copy.
        let manifest = &crate::registry::read_manifest_raw(ctx, manifest["id"].as_str()?).ok()?;
        Self::write(&ctx.root(manifest).ok()?, &ctx.metadata_root(manifest).ok()?,
            manifest["gitManagement"] != "external_read_only")
    }

    fn write(root: &Path, metadata: &Path, managed: bool) -> Option<Self> {
        let root = root.canonicalize().ok()?;
        let mut folders = vec![root.clone(), metadata.canonicalize().ok()?];
        // A save in a managed project also commits.
        if managed {
            if let Some((_, common)) = repository(&root)? {
                folders.push(common);
            }
        }
        Some(Self(folders))
    }

    fn metadata(ctx: &crate::ProjectsContext, manifest: &serde_json::Value) -> Option<Self> {
        Some(Self(vec![ctx.metadata_root(manifest).ok()?.canonicalize().ok()?.join(".creator")]))
    }

    fn apart(&self, other: &Self) -> bool {
        let key = |path: &Path| {
            let text = path.to_string_lossy();
            PathBuf::from(if cfg!(windows) { text.to_lowercase() } else { text.into_owned() })
        };
        self.0.iter().all(|a| other.0.iter().all(|b| {
            let (a, b) = (key(a), key(b));
            !a.starts_with(&b) && !b.starts_with(&a)
        }))
    }
}

/// The working tree and shared Git folder that hold `root`. Some(None): no
/// repository. None: a layout this does not read (a submodule, a separate
/// `core.worktree`, a damaged link) or a remote that is a folder on this PC,
/// which a push writes, so the caller takes turns.
fn repository(root: &Path) -> Option<Option<(PathBuf, PathBuf)>> {
    for tree in root.ancestors() {
        let link = tree.join(".git");
        let meta = match std::fs::symlink_metadata(&link) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        let folder = if meta.is_file() {
            let text = std::fs::read_to_string(&link).ok()?;
            tree.join(text.strip_prefix("gitdir:")?.trim()).canonicalize().ok()?
        } else {
            link.canonicalize().ok()?
        };
        let common = match std::fs::read_to_string(folder.join("commondir")) {
            Ok(text) => folder.join(text.trim()).canonicalize().ok()?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => folder,
            Err(_) => return None,
        };
        let config = std::fs::read_to_string(common.join("config")).ok()?.to_lowercase();
        if config.lines().any(|line| {
            let line = line.trim_start();
            // More configuration elsewhere, or URLs rewritten by `insteadOf`.
            if line.starts_with("[include") || line.starts_with("[url") { return true; }
            // `[core] worktree = x` may share the header's line.
            let line = line.strip_prefix('[').and_then(|l| l.split_once(']')).map_or(line, |(_, rest)| rest.trim_start());
            line.starts_with("worktree") || line.split_once('=')
                .is_some_and(|(key, url)| matches!(key.trim(), "url" | "pushurl") && local_remote(url.trim().trim_matches('"')))
        }) {
            return None;
        }
        return Some(Some((tree.to_path_buf(), common)));
    }
    Some(None)
}

/// Git's own rule: a URL with a scheme, or `host:path` before any slash, is
/// remote. One letter before the colon is a Windows drive.
fn local_remote(url: &str) -> bool {
    if let Some((scheme, _)) = url.split_once("://") {
        let named = !scheme.is_empty() && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c));
        return !named || scheme == "file";
    }
    match url.split_once(':') {
        Some((host, _)) => host.len() < 2 || host.contains(['/', '\\']),
        None => true,
    }
}

impl Owners {
    fn allows(&self, project: &str, usage: &ProjectUse) -> bool {
        !self.whole
            && !self.projects.contains_key(project)
            && self.projects.values().all(|held| held.beside(usage))
    }
}
fn owners() -> &'static (Mutex<Owners>, std::sync::Condvar) {
    static OWNERS: OnceLock<(Mutex<Owners>, std::sync::Condvar)> = OnceLock::new();
    OWNERS.get_or_init(Default::default)
}
fn owned() -> MutexGuard<'static, Owners> {
    owners().0.lock().unwrap_or_else(|e| e.into_inner())
}
/// Held while it lives; see [`Owners`].
pub struct MutationGuard {
    project: Option<String>,
}
impl MutationGuard {
    pub(crate) fn for_drafts(manifest: &serde_json::Value) -> Self {
        Self::for_manifest(manifest, ProjectUse::Local)
    }

    pub(crate) fn for_git_activity(
        ctx: &crate::ProjectsContext,
        manifest: &serde_json::Value,
    ) -> crate::ProjectsResult<Self> {
        let area = || ctx.root(manifest).ok().and_then(|root| Area::git(&root));
        let guard = Self::settled(manifest, area, |area| ProjectUse::Git(Some(area)))
            .unwrap_or_else(|| Self::for_manifest(manifest, ProjectUse::Git(None)));
        // A different Git writer may have kept this request waiting while
        // the project moved. Recheck the registered root before acting.
        ctx.metadata_root(manifest)?;
        Ok(guard)
    }

    /// For a file save or an Undo: beside another project's Git write when the
    /// two share no folder, otherwise in turn with every project.
    pub(crate) fn for_files(ctx: &crate::ProjectsContext, manifest: &serde_json::Value) -> Self {
        Self::settled(manifest, || Area::files(ctx, manifest), ProjectUse::Files).unwrap_or_else(mutation_lock)
    }

    /// For a write that touches only this project's `.creator` folder. Beside other
    /// projects, except a Git write whose repository holds that metadata.
    pub fn for_record(ctx: &crate::ProjectsContext, manifest: &serde_json::Value) -> Self {
        Self::settled(manifest, || Area::metadata(ctx, manifest), ProjectUse::Record).unwrap_or_else(mutation_lock)
    }

    /// Claims the folders named before the wait, unless they are unknown or
    /// changed during it.
    fn settled(
        manifest: &serde_json::Value,
        area: impl Fn() -> Option<Area>,
        usage: impl FnOnce(Area) -> ProjectUse,
    ) -> Option<Self> {
        let before = area()?;
        let guard = Self::for_manifest(manifest, usage(before.clone()));
        (area()? == before).then_some(guard)
    }

    fn for_manifest(manifest: &serde_json::Value, usage: ProjectUse) -> Self {
        match manifest["id"]
            .as_str()
            .filter(|id| crate::context::valid_workspace_id(id))
        {
            Some(id) => lock_project(id, usage),
            None => mutation_lock(),
        }
    }
}
impl Drop for MutationGuard {
    fn drop(&mut self) {
        let mut state = owned();
        match self.project.take() {
            Some(project) => {
                state.projects.remove(&project);
            }
            None => state.whole = false,
        }
        drop(state);
        owners().1.notify_all();
    }
}
/// The whole Files mutation owner, every project at once.
pub fn mutation_lock() -> MutationGuard {
    let mut state = owned();
    while state.whole || !state.projects.is_empty() {
        state = owners().1.wait(state).unwrap_or_else(|e| e.into_inner());
    }
    state.whole = true;
    MutationGuard { project: None }
}
/// The Files mutation owner for one project (its registered id) only.
pub fn project_mutation_lock(project: &str) -> MutationGuard {
    lock_project(project, ProjectUse::Local)
}

fn lock_project(project: &str, usage: ProjectUse) -> MutationGuard {
    let mut state = owned();
    // Claim both in one step so no waiter holds a project while waiting on Git.
    while !state.allows(project, &usage) {
        state = owners().1.wait(state).unwrap_or_else(|e| e.into_inner());
    }
    state.projects.insert(project.to_owned(), usage);
    MutationGuard {
        project: Some(project.to_owned()),
    }
}

fn claims() -> &'static (Mutex<BTreeSet<String>>, std::sync::Condvar) {
    static CLAIMS: (Mutex<BTreeSet<String>>, std::sync::Condvar) = (Mutex::new(BTreeSet::new()), std::sync::Condvar::new());
    &CLAIMS
}
/// N13 (23 Dec 2026): `git worktree add` can take half a minute and used to hold the whole owner
/// above, so every project waited. It holds only what it works on: its repository (against other
/// copies and the app's Git changes there, those in the unfinished copy too) and its project
/// (against another copy at the same place and the project's deletion). The app changes no file in
/// an agent's copy outside Git (`agent_copy_scope_refused`).
///
/// Lock order: registry -> claim -> the owner above -> workspace lease. One claim takes all its
/// names in one step; a thread never takes a second one, nor one while it holds the owner.
pub(crate) struct CopyClaim(Vec<String>);
impl CopyClaim {
    pub(crate) fn take(names: impl IntoIterator<Item = String>) -> Self {
        let names: Vec<String> = names.into_iter().collect();
        let mut held = claims().0.lock().unwrap_or_else(|e| e.into_inner());
        while names.iter().any(|name| held.contains(name)) {
            held = claims().1.wait(held).unwrap_or_else(|e| e.into_inner());
        }
        held.extend(names.iter().cloned());
        Self(names)
    }
    pub(crate) fn project(id: &str) -> String {
        format!("project:{id}")
    }
    /// The Git folder all worktrees of `root` share, read without starting Git.
    pub(crate) fn repository(root: &Path) -> String {
        let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        let shared = root.ancestors().map(|dir| (dir, dir.join(".git"))).find(|(_, git)| git.exists()).and_then(|(dir, git)| {
            if git.is_dir() {
                return git.canonicalize().ok();
            }
            let pointer = std::fs::read_to_string(&git).ok()?;
            let own = dir.join(pointer.strip_prefix("gitdir: ")?.trim_end_matches(['\r', '\n']));
            match std::fs::read_to_string(own.join("commondir")) {
                Ok(common) => own.join(common.trim_end_matches(['\r', '\n'])).canonicalize().ok(),
                Err(_) => own.canonicalize().ok(),
            }
        });
        format!("repository:{}", shared.unwrap_or(root).display())
    }
}
impl Drop for CopyClaim {
    fn drop(&mut self) {
        let mut held = claims().0.lock().unwrap_or_else(|e| e.into_inner());
        self.0.iter().for_each(|name| { held.remove(name); });
        drop(held);
        claims().1.notify_all();
    }
}

#[cfg(test)]
#[path = "files_owners_tests.rs"]
mod tests;

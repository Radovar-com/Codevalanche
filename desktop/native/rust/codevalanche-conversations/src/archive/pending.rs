//! A pending path is a hint, never permission to erase a folder. Recheck
//! the project, chat and references after a lock or profile restore.
use super::{
    deletion::deleted_by_project,
    elsewhere,
    erase::queued_store,
    erase_attachments::{attachment, collect_attachments, erase_unshared, References},
};
use crate::{imports::sources, messages, Context};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

struct Project {
    wid: String,
    deleted: BTreeSet<String>,
    candidates: References,
}

pub(super) struct Scope {
    projects: BTreeMap<PathBuf, Project>,
    homes: Vec<PathBuf>,
    /// Metadata folders of projects that cannot be opened now, such as one
    /// whose own folder is on a drive that is not connected.
    away: Vec<PathBuf>,
}

impl Scope {
    pub(super) fn current(ctx: &Context) -> Self {
        let deleted = deleted_by_project(ctx);
        let mut homes = elsewhere::homes(&ctx.projects.profile_dir, &deleted);
        homes.extend(elsewhere::unmarked_leftovers(&ctx.projects.profile_dir));
        let mut projects = BTreeMap::new();
        let mut away = Vec::new();
        for (wid, ids) in deleted {
            let Ok(root) = ctx.metadata_root(&wid, "workspace.read") else {
                away.extend(
                    ctx.projects
                        .workspace_dir(&wid)
                        .into_iter()
                        // By its real path, as the queue names what waits.
                        .filter_map(|dir| dir.canonicalize().ok()),
                );
                continue;
            };
            let Ok(root) = root.canonicalize() else {
                continue;
            };
            projects.insert(
                root,
                Project {
                    wid,
                    deleted: ids.iter().map(|cid| messages::journal::key(cid)).collect(),
                    candidates: References::default(),
                },
            );
        }
        Self {
            projects,
            homes,
            away,
        }
    }

    /// Keep a locked store or home in the queue. Files are grouped by project
    /// for one reference scan after all the store attempts.
    pub(super) fn retry(
        &mut self,
        path: &Path,
        remove: &mut dyn FnMut(&Path) -> std::io::Result<()>,
    ) -> bool {
        if self.homes.iter().any(|home| home == path) {
            return sources::source_kind(path, true) && remove(path).is_err();
        }
        let Some((root, project)) = self
            .projects
            .iter_mut()
            .find(|(root, _)| path.starts_with(root.join(".creator")))
        else {
            // Nothing can be checked now, so nothing is erased and nothing forgotten.
            return self
                .away
                .iter()
                .any(|root| path.starts_with(root.join(".creator")));
        };
        let Ok(relative) = path.strip_prefix(root) else {
            return false;
        };
        let Some(relative) = relative.to_str() else {
            return false;
        };
        let relative = relative.replace('\\', "/");
        if !messages::path(root, &relative, false).is_ok_and(|resolved| resolved == path) {
            return false;
        }
        if let Some((_, key)) = queued_store(path) {
            if !project.deleted.contains(&key) || !sources::source_kind(path, true) {
                return false;
            }
            collect_attachments(path, &mut project.candidates);
            return remove(path).is_err();
        }
        if attachment(&relative) && sources::source_kind(path, false) {
            project.candidates.paths.insert(relative);
        }
        false
    }

    pub(super) fn retry_attachments(
        self,
        ctx: &Context,
        remove: &mut dyn FnMut(&Path) -> std::io::Result<()>,
        list: &mut Vec<PathBuf>,
    ) {
        for (root, project) in self.projects {
            erase_unshared(
                ctx,
                &project.wid,
                &root,
                &project.deleted,
                project.candidates,
                |path| {
                    if remove(path).is_ok() {
                        return true;
                    }
                    list.push(path.to_owned());
                    false
                },
            );
        }
    }
}

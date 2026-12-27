//! One admitted read on an ingress blocking worker. No flag comes from the
//! workspace, URL or headers. Mutations never inherit a read's cancellation.
use crate::{ProjectsError, ProjectsResult};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

thread_local! {
    static CURRENT: RefCell<Option<Read>> = const { RefCell::new(None) };
}

#[derive(Clone)]
struct Read {
    gone: Arc<AtomicBool>,
    git: Option<GitSettings>,
    private: PrivateFolders,
    /// One managed save, whose commands also write.
    save: bool,
}
type PrivateFolders = Arc<Mutex<Vec<(PathBuf, Arc<crate::git::PrivateFolder>)>>>;

impl Read {
    fn new(gone: Arc<AtomicBool>) -> Self {
        Self { gone, git: None, private: Default::default(), save: false }
    }
}

#[derive(Clone)]
struct GitSettings {
    root: PathBuf,
    executable: PathBuf,
    values: BTreeMap<String, String>,
}

/// Keep one configuration snapshot for this single read, including the
/// activity branch worker. Never reuse command output or repository status.
pub(crate) fn git_settings(
    root: &Path,
    executable: &Path,
    load: impl FnOnce() -> ProjectsResult<BTreeMap<String, String>>,
) -> ProjectsResult<BTreeMap<String, String>> {
    let cached = CURRENT.with(|slot| {
        let current = slot.borrow();
        let settings = current.as_ref()?.git.as_ref()?;
        (settings.root == root && settings.executable == executable)
            .then(|| settings.values.clone())
    });
    if let Some(values) = cached {
        return Ok(values);
    }
    let values = load()?;
    CURRENT.with(|slot| {
        if let Some(read) = slot.borrow_mut().as_mut() {
            read.git = Some(GitSettings {
                root: root.into(),
                executable: executable.into(),
                values: values
                    .iter()
                    .filter(|(k, _)| k.starts_with("core."))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            });
        }
    });
    Ok(values)
}

/// The private Git folder this read already made for `root`. It is never
/// shared with another read, and goes away with the last one that holds it.
pub(crate) fn private_folder(root: &Path) -> Option<Arc<crate::git::PrivateFolder>> {
    let folders = CURRENT.with(|slot| slot.borrow().as_ref().map(|read| read.private.clone()))?;
    let folders = folders.lock().unwrap_or_else(|e| e.into_inner());
    folders.iter().find(|(path, _)| path == root).map(|(_, folder)| folder.clone())
}

pub(crate) fn keep_private_folder(root: &Path, folder: &Arc<crate::git::PrivateFolder>) {
    if let Some(folders) = CURRENT.with(|slot| slot.borrow().as_ref().map(|read| read.private.clone())) {
        folders.lock().unwrap_or_else(|e| e.into_inner()).push((root.into(), folder.clone()));
    }
}

/// After a command that writes, what was kept describes the project before it.
pub(crate) fn forget_private_folders() {
    if let Some(folders) = CURRENT.with(|slot| slot.borrow().as_ref().map(|read| read.private.clone())) {
        folders.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// A file this read counted as unchanged by its content and that has been
/// written since: for work that copies files and not only lists them.
pub(crate) fn unsettled() -> Option<PathBuf> {
    let folders = CURRENT.with(|slot| slot.borrow().as_ref().map(|read| read.private.clone())).unwrap_or_default();
    let folders = folders.lock().unwrap_or_else(|e| e.into_inner());
    folders.iter().find_map(|(_, folder)| folder.unsettled())
}

/// Work that only reads and answers once, also inside a mutation.
pub(crate) fn one_read<T>(work: impl FnOnce() -> T) -> T {
    if current().is_some() {
        return work();
    }
    scoped(Some(Read::new(Arc::new(AtomicBool::new(false)))), work)
}

/// One managed save. Only the commands `git` names there share a settings
/// read; the others read again. It never inherits a read's cancellation.
pub(crate) fn git_save<T>(work: impl FnOnce() -> T) -> T {
    scoped(Some(Read { save: true, ..Read::new(Arc::default()) }), work)
}

pub(crate) fn in_git_save() -> bool {
    CURRENT.with(|slot| slot.borrow().as_ref().is_some_and(|read| read.save))
}

pub(crate) fn child<T>(work: impl FnOnce() -> T) -> impl FnOnce() -> T {
    let snapshot = CURRENT.with(|slot| slot.borrow().clone());
    move || scoped(snapshot, work)
}

/// Where the routes of one project begin.
pub(crate) const WORKSPACE_ROUTES: &str = "/api/codevalanche/workspaces/[workspaceId]/";

pub fn serve<T>(method: &str, route: &str, gone: Arc<AtomicBool>, work: impl FnOnce() -> T) -> T {
    let read = matches!(method, "GET" | "HEAD")
        && matches!(
            route.strip_prefix(WORKSPACE_ROUTES),
            Some("files" | "files/status" | "studio-files" | "compare" | "git" | "search-replace")
        );
    scoped(read.then(|| Read::new(gone)), work)
}

/// A preturn scan runs on its own thread, outside an ingress read. Share
/// only the existing per-root core.* settings for that one scan. HEAD,
/// status and the trusted executable identity are still read each time.
pub fn git_baseline<T>(work: impl FnOnce() -> T) -> T {
    let gone = current().unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    scoped(Some(Read::new(gone)), work)
}

fn scoped<T>(flag: Option<Read>, work: impl FnOnce() -> T) -> T {
    struct Restore(Option<Read>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CURRENT.with(|slot| slot.replace(self.0.take()));
        }
    }
    let _restore = Restore(CURRENT.with(|slot| slot.replace(flag)));
    work()
}

pub(crate) fn current() -> Option<Arc<AtomicBool>> {
    CURRENT.with(|slot| slot.borrow().as_ref().map(|read| read.gone.clone()))
}

/// True only for an active workspace read whose caller has disconnected.
pub fn is_cancelled() -> bool {
    CURRENT.with(|slot| {
        slot.borrow()
            .as_ref()
            .is_some_and(|read| read.gone.load(Ordering::Acquire))
    })
}

pub(crate) fn check() -> ProjectsResult<()> {
    if is_cancelled() {
        return Err(ProjectsError::new(
            499,
            "workspace_read_cancelled",
            "workspace_read_cancelled",
        ));
    }
    Ok(())
}

/// None for one entry that cannot be read, so the caller can mark it and go
/// on. A cancelled read is not such an entry and always ends the work.
pub(crate) fn unless_unreadable<T>(read: ProjectsResult<T>) -> ProjectsResult<Option<T>> {
    match read {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.status == 499 => Err(error),
        Err(_) => check().map(|()| None),
    }
}

/// The project folder itself is there and can be listed.
pub(crate) fn assert_listable(root: &Path) -> ProjectsResult<()> {
    crate::fs::assert_physical_directory(root)?;
    std::fs::read_dir(root)?;
    Ok(())
}

/// [`unless_unreadable`] for one entry below `root`. Without the project
/// folder every entry fails, and that is not a gap but an error.
pub fn unless_unreadable_in<T>(root: &Path, read: ProjectsResult<T>) -> ProjectsResult<Option<T>> {
    let value = unless_unreadable(read)?;
    if value.is_none() {
        assert_listable(root)?;
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{files::tree, git, search};

    #[test]
    fn one_unreadable_entry_is_a_gap_only_while_the_project_folder_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let refused = || Err::<(), _>(ProjectsError::new(400, "path_invalid", ""));
        assert!(unless_unreadable_in(&root, refused()).unwrap().is_none());
        let cancelled = ProjectsError::new(499, "workspace_read_cancelled", "");
        assert_eq!(
            unless_unreadable_in::<()>(&root, Err(cancelled)).unwrap_err().status,
            499
        );
        std::fs::remove_dir(&root).unwrap();
        assert_eq!(unless_unreadable_in(&root, refused()).unwrap_err().status, 404);
        // A file in its place is not the project folder either.
        std::fs::write(&root, "").unwrap();
        assert_eq!(unless_unreadable_in(&root, refused()).unwrap_err().status, 404);
    }

    #[test]
    fn disconnect_stops_file_work_without_poisoning_the_next_project() {
        let first = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let file = first.path().join("data.txt");
        std::fs::write(&file, "first").unwrap();
        std::fs::write(other.path().join("data.txt"), "second").unwrap();
        let gone = Arc::new(AtomicBool::new(false));
        let files = "/api/codevalanche/workspaces/[workspaceId]/files";
        serve("GET", files, gone.clone(), || {
            assert_eq!(tree::read_at(&file, false).unwrap()["content"], "first");
            gone.store(true, Ordering::Release);
            assert_eq!(tree::read_at(&file, true).unwrap_err().status, 499);
            for method in ["PUT", "POST", "DELETE"] {
                serve(method, files, gone.clone(), || check().unwrap());
            }
            assert!(check().is_err());
        });
        serve(
            "HEAD",
            "/api/codevalanche/workspaces/[workspaceId]/search-replace",
            gone.clone(),
            || {
                assert_eq!(search::inventory(first.path()).unwrap_err().status, 499);
            },
        );
        serve(
            "GET",
            "/api/codevalanche/workspaces/[workspaceId]/git",
            gone.clone(),
            || {
                assert!(git::untracked_identity(first.path(), "data.txt").is_none());
            },
        );
        assert!(current().is_none());
        assert_eq!(
            tree::read_at(&other.path().join("data.txt"), false).unwrap()["content"],
            "second"
        );
    }
}

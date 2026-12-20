//! One admitted read on an ingress blocking worker. No flag comes from the
//! workspace, URL or headers. Mutations never inherit a read's cancellation.
use crate::{ProjectsError, ProjectsResult};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

thread_local! {
    static CURRENT: RefCell<Option<Read>> = const { RefCell::new(None) };
}

#[derive(Clone)]
struct Read {
    gone: Arc<AtomicBool>,
    git: Option<GitSettings>,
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

pub(crate) fn child<T>(work: impl FnOnce() -> T) -> impl FnOnce() -> T {
    let snapshot = CURRENT.with(|slot| slot.borrow().clone());
    move || scoped(snapshot, work)
}

pub fn serve<T>(method: &str, route: &str, gone: Arc<AtomicBool>, work: impl FnOnce() -> T) -> T {
    let read = matches!(method, "GET" | "HEAD")
        && matches!(
            route.strip_prefix("/api/codevalanche/workspaces/[workspaceId]/"),
            Some("files" | "files/status" | "studio-files" | "compare" | "git" | "search-replace")
        );
    scoped(read.then_some(Read { gone, git: None }), work)
}

/// A preturn scan runs on its own thread, outside an ingress read. Share
/// only the existing per-root core.* settings for that one scan. HEAD,
/// status and the trusted executable identity are still read each time.
pub fn git_baseline<T>(work: impl FnOnce() -> T) -> T {
    let gone = current().unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    scoped(Some(Read { gone, git: None }), work)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{files::tree, git, search};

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

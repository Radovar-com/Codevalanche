//! The runs the app started, by the pid of the process it started for each
//! (the contained agent helper). Registered when the process is captured,
//! gone when its custody ends. Reading it costs nothing while nobody watches.
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::attribution::RunRoot;
use crate::snapshot::RunKind;

/// The conversation's current title (it can change while the run lives).
pub type TitleSource = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// What a run is, for the heaviest list.
#[derive(Clone)]
pub struct RunTag {
    pub run_id: Option<String>,
    pub conversation_id: Option<String>,
    pub kind: RunKind,
    pub title: Option<TitleSource>,
    /// The folder it works in (its drive counts as one Codevalanche uses).
    pub folder: Option<PathBuf>,
}

/// A title is asked again at most this often.
const TITLE_FRESH: Duration = Duration::from_secs(10);

struct Entry {
    id: u64,
    pid: u32,
    created: Option<u64>,
    tag: RunTag,
    title: Option<(Instant, Option<String>)>,
}

#[derive(Default)]
pub struct RunRegistry {
    entries: Mutex<Vec<Entry>>,
    next: Mutex<u64>,
}

/// Removes its run from the registry when dropped.
pub struct RunRegistration {
    registry: Arc<RunRegistry>,
    id: u64,
}

impl Drop for RunRegistration {
    fn drop(&mut self) {
        self.registry.lock().retain(|e| e.id != self.id);
    }
}

impl RunRegistry {
    /// The registry the app's runs are registered in.
    pub fn global() -> Arc<RunRegistry> {
        static GLOBAL: OnceLock<Arc<RunRegistry>> = OnceLock::new();
        GLOBAL.get_or_init(|| Arc::new(RunRegistry::default())).clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Register `pid` as `tag`'s process; its creation time is read now so a
    /// reused pid is never taken for the run.
    pub fn register(self: &Arc<Self>, pid: u32, tag: RunTag) -> RunRegistration {
        self.register_with_creation(pid, codevalanche_own_processes::birth(pid), tag)
    }

    pub fn register_with_creation(self: &Arc<Self>, pid: u32, created: Option<u64>, tag: RunTag) -> RunRegistration {
        let id = {
            let mut next = self.next.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            *next += 1;
            *next
        };
        let mut entries = self.lock();
        entries.retain(|e| e.pid != pid);
        entries.push(Entry { id, pid, created, tag, title: None });
        RunRegistration { registry: Arc::clone(self), id }
    }

    pub fn len(&self) -> usize {
        self.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The runs as the attribution reads them, titles refreshed when stale.
    pub fn roots(&self) -> Vec<RunRoot> {
        let now = Instant::now();
        let mut entries = self.lock();
        entries
            .iter_mut()
            .map(|entry| {
                let stale = entry.title.as_ref().is_none_or(|(at, _)| now.duration_since(*at) >= TITLE_FRESH);
                if stale {
                    let title = entry.tag.title.as_ref().and_then(|source| source());
                    entry.title = Some((now, title));
                }
                RunRoot {
                    pid: entry.pid,
                    birth: entry.created,
                    run_id: entry.tag.run_id.clone(),
                    conversation_id: entry.tag.conversation_id.clone(),
                    kind: entry.tag.kind,
                    title: entry.title.as_ref().and_then(|(_, t)| t.clone()),
                }
            })
            .collect()
    }

    /// The folders the registered runs work in.
    pub fn folders(&self) -> Vec<PathBuf> {
        self.lock().iter().filter_map(|e| e.tag.folder.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn tag(run: &str, asked: Arc<AtomicU32>) -> RunTag {
        RunTag {
            run_id: Some(run.into()),
            conversation_id: Some("c".into()),
            kind: RunKind::Agent,
            title: Some(Arc::new(move || {
                asked.fetch_add(1, Ordering::SeqCst);
                Some("Title".into())
            })),
            folder: Some(PathBuf::from("E:\\work")),
        }
    }

    #[test]
    fn a_registration_lives_as_long_as_its_guard() {
        let registry = Arc::new(RunRegistry::default());
        let asked = Arc::new(AtomicU32::new(0));
        let guard = registry.register_with_creation(42, Some(7), tag("r1", asked.clone()));
        let roots = registry.roots();
        assert_eq!(roots.len(), 1);
        assert_eq!((roots[0].pid, roots[0].birth, roots[0].title.as_deref()), (42, Some(7), Some("Title")));
        assert_eq!(registry.folders(), [PathBuf::from("E:\\work")]);
        registry.roots();
        assert_eq!(asked.load(Ordering::SeqCst), 1, "the title is not asked at every sample");
        drop(guard);
        assert!(registry.is_empty());
    }

    #[test]
    fn the_same_pid_registered_again_replaces_the_old_run() {
        let registry = Arc::new(RunRegistry::default());
        let asked = Arc::new(AtomicU32::new(0));
        let _old = registry.register_with_creation(42, Some(7), tag("r1", asked.clone()));
        let _new = registry.register_with_creation(42, Some(9), tag("r2", asked));
        let roots = registry.roots();
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].run_id.as_deref(), Some("r2"));
    }
}

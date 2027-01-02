//! The copies a project's first turn needs, made while nobody works: before the first message,
//! and after a turn that started without them because the project is large.
use super::*;
use codevalanche_fs_journal::turn::{discard_copies_of, UndoPreparation};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

/// How long a preparation waits for the app to start or for an agent to finish.
const QUIET_WITHIN: Duration = Duration::from_secs(5 * 60);
/// How long the copies a turn started without wait for quiet: agents may work for hours.
const LATE_WITHIN: Duration = Duration::from_secs(12 * 60 * 60);
/// The disk keeps at least this much: with less, the copies stop and go.
const LEAST_FREE: i128 = 5 * 1024 * 1024 * 1024;

/// Only the current request may finish or forget this project's copies.
/// A removal also has its own identity: by the time its worker runs, the
/// same folder might already belong to a newly added project.
struct Request {
    id: Arc<()>,
    until: Option<Instant>, // None while waiting to discard the old copies.
}

fn waiting() -> MutexGuard<'static, BTreeMap<PathBuf, Request>> {
    static WAITING: Mutex<BTreeMap<PathBuf, Request>> = Mutex::new(BTreeMap::new());
    WAITING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn finish(root: &Path, id: &Arc<()>) -> bool {
    let mut tasks = waiting();
    if tasks.get(root).is_some_and(|job| Arc::ptr_eq(&job.id, id)) {
        tasks.remove(root);
        return true;
    }
    false
}

/// A new preparation must not race the discard that preceded it.
fn copy_guard() -> MutexGuard<'static, ()> {
    static ONE: Mutex<()> = Mutex::new(());
    ONE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The person is about to write: the copies the first turn needs are made meanwhile, one
/// project at a time and never beside a working agent. The answer waits for nothing, and a
/// failure costs only the time it would have saved.
pub fn prepare(ctx: &ProjectsContext, m: &Value, owner: Arc<dyn TurnMutationOwner>) -> ProjectsResult<NativeResponse> {
    start(&ctx.root(m)?, &ctx.profile_dir, owner, QUIET_WITHIN, room_on_disk);
    Ok(NativeResponse::json(202, json!({"ok":true})))
}

/// A turn started without its copies: they go on from where its start left them.
pub fn copy_ahead(root: &Path, profile: &Path, owner: Arc<dyn TurnMutationOwner>) {
    start(root, profile, owner, LATE_WITHIN, room_on_disk);
}

/// The project is being removed: its copies stop, and those no turn names are deleted.
pub fn forget_copies(roots: &[PathBuf], profile: &Path) {
    // Read now: the folder may be gone when the thread comes to it.
    let roots: Vec<PathBuf> = roots.iter().map(|root| resolved(root)).collect();
    let id = Arc::new(());
    {
        let mut tasks = waiting();
        for root in &roots {
            tasks.insert(root.clone(), Request { id: id.clone(), until: None });
        }
    }
    let profile = profile.to_owned();
    let removal = id.clone();
    let started = std::thread::Builder::new().name("undo-forget".into()).spawn(move || {
        for root in roots {
            let _guard = copy_guard();
            if finish(&root, &removal) {
                let _ = discard_copies_of(&root, &profile);
            }
        }
    });
    if started.is_err() {
        waiting().retain(|_, task| !Arc::ptr_eq(&task.id, &id));
    }
}

fn resolved(root: &Path) -> PathBuf {
    std::fs::canonicalize(root).unwrap_or_else(|_| root.to_owned())
}
/// A disk that does not say how much is free stops nothing.
pub fn room_on_disk(profile: &Path) -> bool {
    codevalanche_projects::onboarding::available_bytes(profile).map_or(true, |free| free >= LEAST_FREE)
}

/// One thread for each project; asked again meanwhile, it only waits longer.
pub(super) fn start(root: &Path, profile: &Path, owner: Arc<dyn TurnMutationOwner>, within: Duration, room: fn(&Path) -> bool) -> Option<std::thread::JoinHandle<()>> {
    let (root, profile, until) = (resolved(root), profile.to_owned(), Instant::now() + within);
    let id = Arc::new(());
    {
        let mut tasks = waiting();
        if let Some(earlier) = tasks.get_mut(&root).and_then(|job| job.until.as_mut()) {
            if Instant::now() < *earlier {
                *earlier = until.max(*earlier);
                return None;
            }
        }
        tasks.insert(root.clone(), Request { id: id.clone(), until: Some(until) });
    }
    let key = root.clone();
    let worker = id.clone();
    let started = std::thread::Builder::new().name("undo-prepare".into()).spawn(move || {
        let settled = copy_when_quiet(&root, &profile, owner.as_ref(), room, &worker);
        if finish(&root, &worker) {
            if let Some(room) = settled {
                owner.copies_settled(&root, &profile, room);
            }
        }
    });
    if started.is_err() {
        finish(&key, &id);
    }
    started.ok()
}

/// `Some(true)`: the copies are made or cannot be. `Some(false)`: the disk is short, they are
/// deleted. `None`: the time is over or the project was removed; a later message may ask again.
fn copy_when_quiet(root: &Path, profile: &Path, owner: &dyn TurnMutationOwner, room: fn(&Path) -> bool, id: &Arc<()>) -> Option<bool> {
    let lower = crate::journal_compaction::schedule::lower_priority;
    lower();
    let wanted = || waiting().get(root).is_some_and(|job| {
        Arc::ptr_eq(&job.id, id) && job.until.is_some_and(|until| Instant::now() < until)
    });
    while wanted() {
        // Let go while it waits for quiet: an agent at work for hours holds no other project.
        let one = copy_guard();
        if !wanted() {
            return None;
        }
        if owner.quiet() {
            if !wanted() {
                return None;
            }
            if !room(profile) {
                let _ = discard_copies_of(root, profile);
                return Some(false);
            }
            let done = TurnStore::open(root, profile)
                .and_then(|store| store.prepare(&|| owner.quiet() && wanted() && room(profile), &lower));
            // Stopped: a turn began. It has its snapshot, or the copies go on after it.
            if !matches!(done, Ok(UndoPreparation::Paused | UndoPreparation::Stopped)) {
                return Some(true);
            }
        }
        drop(one);
        std::thread::sleep(Duration::from_millis(500));
    }
    None
}

#[cfg(test)]
#[path = "copies_tests.rs"]
mod tests;

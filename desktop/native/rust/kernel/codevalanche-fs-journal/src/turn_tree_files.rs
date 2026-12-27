//! The files of one capture, read by a few threads. Copying a small file is mostly
//! waiting for the disk, and one after another 2,500 of them passed the opening
//! snapshot's 15 seconds on a busy PC: the turn waited, then had no Undo.
use super::*;
use crate::io_scope::Scope;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};

const READERS: usize = 8;
/// Below this many files for each, another thread costs more than it brings.
const FILES_PER_READER: usize = 16;
/// A reader takes this many neighbours at once: the folder they share is opened once for them.
const TOGETHER: usize = 8;
/// How long the files are read before their pace says anything.
const PACE_AFTER: Duration = Duration::from_secs(3);

/// Two files with the same content are one blob: only one thread at a time looks for
/// it and writes it, so neither replaces a blob the other is reading.
pub(crate) fn one_writer(digest: &str) -> MutexGuard<'static, ()> {
    static SHARDS: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];
    let shard = digest.get(..2).and_then(|two| usize::from_str_radix(two, 16).ok()).unwrap_or(0);
    held(&SHARDS[shard % SHARDS.len()])
}
fn held<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A project with more files than this is large; a smaller one is given its whole time.
const LARGE: usize = 10_000;

/// In a large project, at this pace the files alone take more than the time left, so
/// waiting for the limit would only delay the turn that has no Undo either way.
fn hopeless(done: usize, total: usize, spent: Duration, left: Duration) -> bool {
    total > LARGE && spent >= PACE_AFTER && spent.as_secs_f64() * (total - done) as f64 > left.as_secs_f64() * done as f64
}

enum Read {
    Node(Box<Node>),
    Volatile,
    /// The room left was held by other threads: read again when they are done.
    Later,
}

/// Reads `files` into the tree; those that change meanwhile become volatile.
pub(super) fn read_files(
    filesystem: &WorkspaceFs,
    blobs: &BlobStore,
    limits: &FsLimits,
    files: &[PathBuf],
    budget: &mut CaptureBudget,
    tree: &mut Tree,
) -> FsResult<()> {
    let deadline = budget.deadline;
    let started = Instant::now();
    let room = AtomicU64::new(budget.remaining);
    let (next, done, stop) = (AtomicUsize::new(0), AtomicUsize::new(0), AtomicBool::new(false));
    let read = Mutex::new(Vec::with_capacity(files.len()));
    let failed: Mutex<Option<(usize, FsError)>> = Mutex::new(None);
    let work = || {
        let (mut mine, mut folder) = (0..0, None);
        while !stop.load(Ordering::Relaxed) {
            let at = mine.next().unwrap_or_else(|| {
                let first = next.fetch_add(TOGETHER, Ordering::Relaxed);
                mine = first + 1..first + TOGETHER;
                first
            });
            let Some(path) = files.get(at) else { return };
            let now = Instant::now();
            let late = deadline.is_some_and(|deadline| {
                now >= deadline || hopeless(done.load(Ordering::Relaxed), files.len(), now - started, deadline - now)
            });
            let result = if late {
                Err(FsError::limit_exceeded(TIME_LIMIT))
            } else {
                read_one(filesystem, blobs, limits, path, &room, &mut folder)
            };
            match result {
                Ok(node) => {
                    held(&read).push((at, node));
                    done.fetch_add(1, Ordering::Relaxed);
                }
                Err(error) => {
                    stop.store(true, Ordering::Relaxed);
                    let mut first = held(&failed);
                    if first.as_ref().is_none_or(|(earlier, _)| at < *earlier) {
                        *first = Some((at, error));
                    }
                }
            }
        }
    };
    let scope = Scope::current();
    std::thread::scope(|threads| {
        for _ in 1..READERS.min(files.len().div_ceil(FILES_PER_READER)) {
            let (work, scope) = (&work, scope.clone());
            // A thread that cannot start leaves its files to the others.
            let _ = std::thread::Builder::new()
                .name("turn-snapshot".into())
                .spawn_scoped(threads, move || Scope::run(scope, work));
        }
        work();
    });
    if let Some((_, error)) = failed.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner()) {
        return Err(error);
    }
    budget.remaining = room.into_inner();
    let mut read = read.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner());
    read.sort_unstable_by_key(|(at, _)| *at);
    for (at, node) in read {
        let path = &files[at];
        let node = match node {
            Read::Later => match read_node_with_budget(filesystem, path, blobs, limits, budget) {
                Ok(Some(node)) => Some(node),
                Ok(None) => None,
                Err(error) if volatile_error(&error) => None,
                Err(error) => return Err(error),
            },
            Read::Node(node) => Some(*node),
            Read::Volatile => None,
        };
        match node {
            Some(node) => {
                tree.insert(path.clone(), node);
            }
            None => {
                budget.volatile.insert(path.clone());
            }
        }
    }
    Ok(())
}

/// Copies the files of a folder ahead of its first turn, two at a time: the disk
/// stays the person's. A file that changes meanwhile is the turn's to read.
/// Whether all were reached before `wanted` said no.
pub(crate) fn prepare_files(
    filesystem: &WorkspaceFs,
    blobs: &BlobStore,
    limits: &FsLimits,
    files: &[PathBuf],
    room: &AtomicU64,
    wanted: &(dyn Fn() -> bool + Sync),
    on_thread: &(dyn Fn() + Sync),
    copied: &(dyn Fn() + Sync),
) -> FsResult<bool> {
    let (next, cut) = (AtomicUsize::new(0), AtomicBool::new(false));
    let failed = Mutex::new(None);
    let work = || {
        on_thread();
        while held(&failed).is_none() {
            let Some(path) = files.get(next.fetch_add(1, Ordering::Relaxed)) else { return };
            if !wanted() {
                return cut.store(true, Ordering::Relaxed);
            }
            match read_one(filesystem, blobs, limits, path, room, &mut None) {
                Ok(_) => copied(),
                Err(error) => *held(&failed) = Some(error),
            }
        }
    };
    std::thread::scope(|threads| {
        let _ = std::thread::Builder::new().name("undo-prepare".into()).spawn_scoped(threads, &work);
        work();
    });
    failed.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner()).map_or(Ok(!cut.into_inner()), Err)
}

/// Takes the file's size out of the shared room before reading it, and gives back
/// what its content did not need.
fn read_one(filesystem: &WorkspaceFs, blobs: &BlobStore, limits: &FsLimits, path: &Path, room: &AtomicU64, folder: &mut HeldFolder) -> FsResult<Read> {
    let mut disk_exhausted = false;
    let result = read_with(filesystem, path, folder, |file, size| {
        let mut taken = 0;
        let _ = room.fetch_update(Ordering::AcqRel, Ordering::Acquire, |left| {
            taken = size.min(left);
            Some(left - taken)
        });
        let digest = blobs.put_open_file_with_budget_status(file, limits, &mut taken, path, &mut disk_exhausted);
        room.fetch_add(taken, Ordering::AcqRel);
        digest
    });
    match result {
        // A folder took the file's place: nobody walked it, so it is not an empty one.
        Ok(Some(node)) if node.kind == NodeKind::Directory => Ok(Read::Volatile),
        Ok(Some(node)) => Ok(Read::Node(Box::new(node))),
        Ok(None) => Ok(Read::Volatile),
        // Also a file that grew past the size it was given while it was read.
        Err(error) if disk_exhausted || error.code == FsErrorCode::LimitExceeded => Ok(Read::Later),
        Err(error) if volatile_error(&error) => Ok(Read::Volatile),
        Err(error) => Err(error),
    }
}

/// The same as `read_node`, for a comparison: it keeps no copy.
pub(crate) fn inspect_node(filesystem: &WorkspaceFs, path: &Path, limits: &FsLimits) -> FsResult<Option<Node>> {
    read_with(filesystem, path, &mut None, |file, _| inspect_file(file, limits, path))
}

/// The digest of an open file, without keeping a copy of it. Reads from its start.
pub(crate) fn inspect_file(file: &mut std::fs::File, limits: &FsLimits, path: &Path) -> FsResult<String> {
    let before = file.metadata().map_err(|error| crate::capability::io_error(error, path))?;
    let digest = crate::blobs::stream_hashed(file, None, limits, path)?;
    crate::blobs::check_open_file_unchanged(file, &before, path)?;
    Ok(digest)
}

#[cfg(test)]
#[path = "turn_tree_files_tests.rs"]
mod tests;

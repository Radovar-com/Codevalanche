//! The first turn of a folder copies every file, each one synced: 3.5 to 6.7 s
//! for 2,522 files on Windows (23 Dec 2026), while the person waits. The copies
//! are made ahead, while they write their message. They are only copies: `begin`
//! still reads the whole folder twice and checks each one it uses again.
//!
//! Preparing takes no turn lock, so it never delays a turn: a turn that begins
//! stops it. Only a folder without a kept turn is prepared, up to `MOST_FILES`
//! and `most_ahead`. A `prepared` file marks the copies no turn names yet; what
//! no turn used within `UNUSED_FOR` is deleted.
//!
//! 29 Dec 2026: a project of 771 MB never had its Undo. Its first copies needed more than
//! the 15 s of a turn's start, were thrown away above 256 MB, and began again from nothing.
//! They now stay up to what the copies of a kept turn may take, and go on while nobody works.
use super::*;
use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Mutex, MutexGuard};

/// About 80 s of quiet copying on a Windows PC for 20,000 files. A larger project goes on
/// without Undo rather than wait at each message.
const MOST_FILES: usize = 30_000;
/// As much as the copies of the kept turns may take (`TurnStore::limits`).
const MOST_BYTES: u64 = 1024 * 1024 * 1024;
/// An agent's own copy of a repository is thrown away with its work, and there may be many.
const MOST_BYTES_OF_A_CHECKOUT: u64 = 256 * 1024 * 1024;
const UNUSED_FOR: i64 = 24 * 60 * 60 * 1000;
/// More prepared folders than this without a turn: the oldest are deleted.
const MOST_UNUSED: usize = 4;
/// And more bytes than this in all of them.
const MOST_UNUSED_BYTES: u64 = 2 * MOST_BYTES;
const MARK: &str = "prepared";
const WHOLE: &str = " whole";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UndoPreparation {
    /// Every file of the folder has its copy.
    Whole,
    /// A turn began meanwhile; the copies made so far are its own to use.
    Stopped,
    /// The caller no longer wants it now; asked again, it goes on from here.
    Paused,
    /// A turn is kept, one begins, another window prepares it, it is whole, or too large.
    NotNeeded,
}

/// Who is at a folder's first copies in this process.
#[derive(Default)]
struct Use {
    begins: usize,
    preparing: Option<Arc<AtomicBool>>,
}
fn uses() -> MutexGuard<'static, BTreeMap<PathBuf, Use>> {
    static USES: Mutex<BTreeMap<PathBuf, Use>> = Mutex::new(BTreeMap::new());
    USES.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
fn leave(state: &Path, change: impl FnOnce(&mut Use)) {
    let mut uses = uses();
    if let Some(entry) = uses.get_mut(state) {
        change(entry);
        if entry.begins == 0 && entry.preparing.is_none() {
            uses.remove(state);
        }
    }
}

/// Held while a turn begins: preparing stops, and does not start again meanwhile.
pub(super) struct Beginning(PathBuf);
impl Beginning {
    pub(super) fn of(state: &Path) -> Self {
        let mut uses = uses();
        let entry = uses.entry(state.to_owned()).or_default();
        entry.begins += 1;
        if let Some(stop) = &entry.preparing {
            stop.store(true, Ordering::Release);
        }
        Self(state.to_owned())
    }
}
impl Drop for Beginning {
    fn drop(&mut self) {
        leave(&self.0, |entry| entry.begins -= 1);
    }
}

struct Preparing {
    state: PathBuf,
    stop: Arc<AtomicBool>,
}
impl Preparing {
    fn of(state: &Path) -> Option<Self> {
        let mut uses = uses();
        if uses.contains_key(state) {
            return None;
        }
        let stop = Arc::new(AtomicBool::new(false));
        uses.insert(state.to_owned(), Use { begins: 0, preparing: Some(stop.clone()) });
        Some(Self { state: state.to_owned(), stop })
    }
}
impl Drop for Preparing {
    fn drop(&mut self) {
        leave(&self.state, |entry| entry.preparing = None);
    }
}

impl TurnStore {
    /// Copies the folder's files ahead of its first turn, while `wanted` says so.
    /// `on_thread` runs once on each thread that copies.
    pub fn prepare(&self, wanted: &(dyn Fn() -> bool + Sync), on_thread: &(dyn Fn() + Sync)) -> FsResult<UndoPreparation> {
        let Some(preparing) = Preparing::of(&self.state) else { return Ok(UndoPreparation::NotNeeded) };
        if !self.snapshots()?.is_empty() || marked(&self.state).is_some_and(|(at, whole)| whole && fresh(at)) {
            return Ok(UndoPreparation::NotNeeded);
        }
        let stop = &preparing.stop;
        let most = self.most_ahead();
        let files = match turn_tree::files_to_prepare(&self.filesystem, &self.blobs, &self.limits, stop, MOST_FILES, most) {
            Ok(Some(files)) => files,
            Ok(None) => return Ok(UndoPreparation::NotNeeded),
            Err(_) if stop.load(Ordering::Acquire) => return Ok(UndoPreparation::Stopped),
            Err(error) => return Err(error),
        };
        self.write_mark("")?;
        self.event("prepare:marked");
        let room = AtomicU64::new(most.saturating_sub(self.blobs.size_bytes()?));
        let copied = turn_tree::files::prepare_files(&self.filesystem, &self.blobs, &self.limits, &files, &room, &|| !stop.load(Ordering::Acquire) && wanted(), on_thread, &|| self.event("prepare:copied"));
        if stop.load(Ordering::Acquire) {
            return Ok(UndoPreparation::Stopped);
        }
        match copied {
            Ok(true) => {
                self.write_mark(WHOLE)?;
                Ok(UndoPreparation::Whole)
            }
            Ok(false) => Ok(UndoPreparation::Paused),
            Err(error) => {
                // A full disk, most likely: nothing prepared is worth keeping then.
                let _ = self.discard_prepared();
                Err(error)
            }
        }
    }
    /// How many bytes of this folder's copies may be made before a turn needs them.
    pub(super) fn most_ahead(&self) -> u64 {
        if self.root.join(".git").is_file() { MOST_BYTES_OF_A_CHECKOUT } else { MOST_BYTES }
    }
    /// The copies no turn names yet: whether every file had its own when they were made.
    /// They are never an Undo: only a turn that begins, and reads each file again, has one.
    pub fn copies_ahead(&self) -> Option<bool> {
        marked(&self.state).filter(|(at, _)| fresh(*at)).map(|(_, whole)| whole)
    }
    /// Deletes the copies no turn names. False: they are in use now, or could not be deleted.
    pub fn discard_copies_ahead(&self) -> bool {
        let Some(_alone) = Preparing::of(&self.state) else { return false };
        !self.mark().exists() || self.discard_prepared().is_ok()
    }
    /// Under the turn lock: the copies of a first snapshot that ran out of time stay for the
    /// next one, as prepared copies do and as long. Whether they do: not beside a kept turn,
    /// whose own copies are enough, and not beyond `most_bytes`.
    pub(super) fn keep_unfinished(&self, most_bytes: u64) -> bool {
        self.snapshots().is_ok_and(|kept| kept.is_empty())
            && self.blobs.size_bytes().is_ok_and(|bytes| (1..=most_bytes).contains(&bytes))
            && self.write_mark("").is_ok()
    }
    /// Whether a first snapshot fits its time once every file has its copy: makes the copies
    /// that are missing, without a time limit, then reads the folder twice as `begin` does.
    /// Takes no turn lock. `None`: this folder cannot have its copies made ahead, or has grown
    /// past what may stay: these reads copy too.
    pub fn fits_with_copies(&self, on_thread: &(dyn Fn() + Sync)) -> Option<bool> {
        self.fits_within(self.most_ahead(), on_thread)
    }
    fn fits_within(&self, most_bytes: u64, on_thread: &(dyn Fn() + Sync)) -> Option<bool> {
        self.prepare(&|| true, on_thread).ok()?;
        if !marked(&self.state).is_some_and(|(at, whole)| whole && fresh(at)) {
            return None;
        }
        let limits = FsLimits { max_blob_store_bytes: self.limits.max_blob_store_bytes.min(most_bytes), ..self.limits };
        let deadline = Some(std::time::Instant::now() + turn_tree::turn_begin_capture_limit());
        for _ in 0..2 {
            match turn_tree::capture_scoped_with_budget_status(&self.filesystem, &self.blobs, &limits, deadline, &[], true) {
                (Ok(_), _) => {}
                (Err(_), true) => return None,
                (Err(_), false) => return Some(false),
            }
        }
        Some(true)
    }
    fn write_mark(&self, end: &str) -> FsResult<()> {
        atomic::write_atomic(&self.mark(), format!("{}{end}", clock_ms()).as_bytes(), &atomic::AtomicWriteOptions::durable(), &self.limits)?;
        Ok(())
    }
    fn mark(&self) -> PathBuf {
        self.state.join(MARK)
    }
    /// Under the turn lock of a folder without a turn: whether its copies are to be
    /// kept for the turn that begins. The mark serves one turn.
    pub(super) fn take_prepared(&self) -> bool {
        let fresh = marked(&self.state).is_some_and(|(at, _)| fresh(at));
        // A mark another program holds open is no reason to refuse the turn.
        let _ = atomic::remove_file_idempotent(&self.mark());
        fresh
    }
    /// The copies no turn names, and their mark. A kept turn loses nothing.
    pub(super) fn discard_prepared(&self) -> FsResult<()> {
        let _guard = self.guard(clock_ms())?;
        self.require_no_pending()?;
        self.blobs.prune(&blob_refs(&self.snapshots()?), &self.limits)?;
        atomic::remove_file_idempotent(&self.mark())?;
        Ok(())
    }
}

/// When the copies were made, and whether every file has its own.
fn marked(state: &Path) -> Option<(i64, bool)> {
    let text = fs::read_to_string(state.join(MARK)).ok()?;
    let (at, whole) = text.strip_suffix(WHOLE).map_or((text.as_str(), false), |at| (at, true));
    Some((at.parse().ok()?, whole))
}
/// The clock may be put back a little after the copies are made: they are as good as before.
fn fresh(at: i64) -> bool {
    clock_ms().saturating_sub(at).saturating_abs() < UNUSED_FOR
}

/// Deletes the copies no turn used within a day, and the oldest beyond a few.
/// Returns the folders cleaned; one that is in use is left for the next time.
pub fn discard_unused_preparations(state_base: &Path) -> FsResult<usize> {
    let now = clock_ms();
    let mut found: Vec<_> = retire::turn_states(state_base)?
        .into_iter()
        .filter(|state| state.join(MARK).exists())
        .map(|state| (marked(&state).map(|(at, _)| at).filter(|at| *at - now < UNUSED_FOR).unwrap_or(0), state))
        .collect();
    found.sort_by(|a, b| b.cmp(a));
    let (mut cleaned, mut bytes) = (0, 0u64);
    for (at_place, (at, state)) in found.into_iter().enumerate() {
        let Ok(store) = TurnStore::state_only(&state) else { continue };
        if at_place < MOST_UNUSED && now - at < UNUSED_FOR {
            bytes = bytes.saturating_add(store.blobs.size_bytes().unwrap_or(0));
            if bytes <= MOST_UNUSED_BYTES {
                continue;
            }
        }
        cleaned += usize::from(store.discard_copies_ahead());
    }
    Ok(cleaned)
}

/// Deletes the copies no turn names of the project that stood at `root`, a resolved path: the
/// project is being removed, its folder may be gone already. Its turns stay as they are.
pub fn discard_copies_of(root: &Path, state_base: &Path) -> FsResult<()> {
    let key = retire::state_key(root);
    for state in retire::turn_states(state_base)? {
        let own = state.file_name().and_then(|name| name.to_str())
            .is_some_and(|name| name.strip_prefix(key.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with(".folder-")));
        if own {
            TurnStore::state_only(&state)?.discard_copies_ahead();
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "turn_prepare_tests.rs"]
mod tests;

//! Cross-process advisory locking for a transaction root.
//!
//! Two Codevalanche processes coexist on a developer machine as a matter of routine:
//! the dev server and the installed EXE, pointed at the same workspace. If both
//! drive transactions against one root at the same time, two intent streams
//! interleave in the journal and recovery can no longer tell which pre-image
//! belongs to which transaction — at which point the undo store has stopped
//! being an undo store. This module makes that overlap impossible.
//!
//! # Why the lock is a `create_new` and nothing else
//!
//! The tempting implementation is "read the lock file; if nobody holds it,
//! write my name into it". That is a TOCTOU race with a window wide enough to
//! drive a truck through: both processes read *absent*, both decide they may
//! proceed, both write, the second write wins the file and both believe they
//! hold the lock. `OpenOptions::create_new(true)` collapses the check and the
//! claim into one filesystem operation, and it is the only such primitive that
//! is atomic on every filesystem this product ships on — NTFS, ReFS, APFS,
//! ext4, and the SMB shares people put their repos on anyway. Everything else
//! here — the record, the heartbeat, the reclaim — is bookkeeping layered on
//! that single atomic act.
//!
//! # Durability, and the one fsync this module deliberately omits
//!
//! The record body is written and [`File::sync_all`]ed before the guard is
//! handed to the caller, because a lock file that survives a power cut with a
//! torn record is unreadable, and an unreadable lock wedges the root until a
//! human deletes it. The containing directory is *not* fsynced. That is a
//! choice, not an oversight: a lock whose directory entry did not survive a
//! power cut is a lock nobody holds, which is exactly the correct post-crash
//! state. (Windows has no directory fsync reachable from `std` in any case —
//! `File::open` on a directory fails there — so the rest of this crate carries
//! the same gap for writes where it actually costs something.)
//!
//! # Liveness is knowledge on Linux and a guess on Windows
//!
//! Deciding that a lock may be stolen requires knowing its holder is gone.
//! Without `unsafe` there is no `OpenProcess`, no `kill(pid, 0)`, so
//! [`is_process_alive`] answers honestly: proven-dead where `std` can prove it,
//! and *alive* everywhere it cannot. A wrong "still alive" delays a reclaim; a
//! wrong "dead" hands one root to two writers. Only the second one corrupts
//! anything.
//!
//! On Windows the pid is not the only evidence available. The guard keeps its
//! lock file open denying `FILE_SHARE_DELETE`, so the rename that reclamation
//! must perform simply fails while the holder's process lives and succeeds the
//! instant the kernel closes its handles. That makes the reclaim path safe on
//! the platform where the pid check is blindest — see [`reclaim`].

use std::fs::{self, File, FileTimes, Metadata, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::{FsError, FsErrorCode, FsResult};
use crate::limits::FsLimits;
use crate::meta::system_time_to_millis;

#[path = "lock_directory_identity.rs"]
mod directory_identity;
use directory_identity::{directory_identity, DirectoryIdentity};

/// First sleep between acquisition attempts.
const BACKOFF_START_MS: u64 = 5;

/// Ceiling on the sleep between acquisition attempts. Past a quarter second the
/// extra patience buys nothing and the caller's own timeout is what matters.
const BACKOFF_CAP_MS: u64 = 250;

/// Largest lock file this module will read. A lock record is a couple of
/// hundred bytes; anything larger is not a lock record, and reading it into
/// memory to find that out is how a hostile workspace turns a lock check into
/// an allocation attack.
const LOCK_RECORD_MAX_BYTES: u64 = 64 * 1024;

/// A permanent share-lease namespace occupies the legacy directory-lock name
/// deliberately. Its marker is immutable evidence, not a stale owner record.
/// Reapers must refuse before mtime inspection or rename. A malformed marker
/// is still evidence of an attempted cutover and can never authorize cleanup.
const PERMANENT_SHARE_LEASE_PROTOCOL_FILE: &str = "protocol.json";

/// How many times acquisition may retry without sleeping.
///
/// An immediate retry is only taken when the previous pass observed real
/// progress — the lock file vanished, or this process reclaimed it. Both are
/// rare and neither can legitimately repeat, so the counter exists purely to
/// stop a pathological loop (a peer creating and deleting the lock in a tight
/// cycle) from spinning a core until the wait budget expires.
const MAX_IMMEDIATE_RETRIES: u32 = 8;

/// Suffix for the sideline name a stale lock is renamed to before reclamation.
const STALE_SUFFIX: &str = ".stale";

static DIRECTORY_SIDELINE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Who claims to be holding a root, in enough detail for a human to go find
/// them.
///
/// `label` is what turns `LockBusy` from a dead end into a diagnosis: "held by
/// pid 21804 (codevalanche-desktop 0.1.34)" tells the user which window to close.
/// `started_ms` is the holder's own clock reading at acquisition, recorded and
/// never compared against another machine's clock — it is evidence, not input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockOwner {
    pub pid: u32,
    pub started_ms: i64,
    pub label: String,
}

/// The on-disk form: the owner plus the freshness proof.
///
/// `heartbeat_ms` is separate from `started_ms` because a long transaction is
/// not a stale one. Without a heartbeat the only way to tell a five-minute
/// write from a crashed process is to guess, and every guess in that direction
/// is a chance to steal a live holder's root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockRecord {
    #[serde(flatten)]
    owner: LockOwner,
    heartbeat_ms: i64,
}

/// What a single look at the lock path saw.
struct Sighting {
    /// The exact bytes observed. Reclamation carries these forward so it can
    /// prove, after the rename, that it moved aside the file it judged rather
    /// than a fresh lock some other process created a microsecond earlier.
    raw: Vec<u8>,
    /// `None` when a lock file exists but holds no record at all — the residue
    /// of a crash between the create and the first write. Unparseable *content*
    /// is a different thing and never reaches here; it is a `LockBroken` error.
    record: Option<LockRecord>,
    /// The timestamp staleness is measured against: the recorded heartbeat, or
    /// for a record-less file its mtime, which is the only bound on its age
    /// that survives the crash that produced it.
    heartbeat_ms: i64,
}

/// Three-valued liveness, because "I cannot tell" and "it is running" lead to
/// the same conservative refusal but not to the same reclaim decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Liveness {
    Alive,
    Dead,
    Unknown,
}

/// Why a `create_new` attempt failed: someone else holds the name, or the
/// filesystem said something that waiting will not fix.
enum Attempt {
    Held,
    Fatal(FsError),
}

/// A held lock. Releasing it is not optional — dropping the guard deletes the
/// lock file, so a panic inside a transaction cannot leave the root fenced off
/// from the process that is still running.
#[derive(Debug)]
pub struct LockGuard {
    path: PathBuf,
    owner: LockOwner,
    /// Kept open for the life of the lock. On Windows this handle is the
    /// enforcement mechanism, not an optimization: it denies `FILE_SHARE_DELETE`
    /// so no other process can rename or delete the lock out from under a live
    /// holder, whatever the pid check believes.
    file: Option<File>,
    release_attempted: bool,
}

impl LockGuard {
    /// Who this guard says holds the lock, for receipts and error messages.
    pub fn owner(&self) -> &LockOwner {
        &self.owner
    }

    /// The lock file's path, so a caller can name it in a diagnostic without
    /// reconstructing the convention.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Refreshes the freshness proof.
    ///
    /// A transaction that legitimately runs longer than `lock_stale_ms` must
    /// call this, or a waiter will eventually conclude the holder died. The
    /// write goes through the handle this guard already owns, so a heartbeat
    /// cannot accidentally recreate a lock file that was reclaimed while the
    /// caller was not looking.
    pub fn heartbeat(&self, now_ms: i64) -> FsResult<()> {
        let file = self.file.as_ref().ok_or_else(|| {
            FsError::new(FsErrorCode::LockBroken, "lock guard has already been released")
                .with_path(&self.path)
        })?;
        let record = LockRecord { owner: self.owner.clone(), heartbeat_ms: now_ms };
        write_record(file, &record, &self.path)
    }

    /// Releases the lock and reports whether the release was clean.
    ///
    /// Consumes the guard because a released lock is not a lock. The `Drop`
    /// path does the same work and swallows the outcome; call this when you
    /// want to know that the lock file actually went away.
    pub fn release(mut self) -> FsResult<()> {
        self.release_inner()
    }

    fn release_inner(&mut self) -> FsResult<()> {
        // `release(self)` is followed by Drop. Once this acquisition has
        // released its name, a second probe could observe a new holder's
        // create_new claim before that holder writes its owner record.
        if std::mem::replace(&mut self.release_attempted, true) {
            return Ok(());
        }
        // Close our own handle first. On Windows the lock file is opened
        // denying delete sharing, so leaving it open would make our own
        // `remove_file` lose to ourselves.
        drop(self.file.take());

        // Never delete a lock this process no longer owns. A stalled holder
        // whose lock was reclaimed must not, on waking, delete the reclaimer's
        // lock — that hands the root to a third process while the reclaimer is
        // mid-transaction.
        match probe(&self.path) {
            Ok(None) => return Ok(()),
            Ok(Some(seen)) => {
                if let Some(record) = &seen.record {
                    if record.owner != self.owner {
                        return Err(FsError::new(
                            FsErrorCode::LockBroken,
                            format!(
                                "lock was reclaimed by pid {} ({}) before release; leaving it in place",
                                record.owner.pid, record.owner.label
                            ),
                        )
                        .with_path(&self.path));
                    }
                }
            }
            Err(error) => return Err(error),
        }

        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => {
                Err(FsError::from_io(&error, Some(&self.path), "could not remove lock file"))
            }
        }
    }
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        // A failure here is already reportable through `release`; panicking in
        // a destructor during unwinding aborts the process, which would turn a
        // recoverable transaction failure into a crash.
        let _ = self.release_inner();
    }
}

/// A directory lock compatible with `proper-lockfile`'s on-disk protocol.
///
/// The directory stays empty on platforms that permit safe identity checks.
/// Windows carries one private delete-on-close sentinel while the host is live;
/// older builds inspect only the directory mtime, and a crashed host removes
/// the sentinel automatically before their stale recovery runs.
#[derive(Debug)]
pub struct DirectoryLockGuard {
    path: PathBuf,
    handle: Option<File>,
    delete_on_close_sentinel: Option<File>,
    identity: DirectoryIdentity,
    modified_ms: i64,
}

/// Whether a directory release failed after the acquired directory was safely
/// sidelined and its identity revalidated. Earlier errors remain uncertain.
#[derive(Debug)]
pub enum DirectoryReleaseError {
    Uncertain(FsError),
    CleanupOnly(FsError),
}
impl DirectoryReleaseError {
    pub fn into_error(self) -> FsError {match self {Self::Uncertain(e)|Self::CleanupOnly(e)=>e}}
}
impl DirectoryLockGuard {
    /// Refreshes the exact directory mtime that `proper-lockfile` treats as its
    /// freshness proof. The open handle is the authority: on Windows it also
    /// denies delete sharing, so a live holder cannot be stale-stolen.
    pub fn heartbeat(&mut self, now_ms: i64) -> FsResult<()> {
        let handle = self.handle.as_ref().ok_or_else(|| {
            FsError::new(FsErrorCode::LockBroken, "directory lock has already been released")
                .with_path(&self.path)
        })?;
        set_handle_modified_ms(handle, now_ms, &self.path)?;
        let held = handle.metadata().map_err(|error| {
            FsError::from_io(&error, Some(&self.path), "could not inspect directory lock handle")
        })?;
        let observed = fs::symlink_metadata(&self.path).map_err(|error| {
            FsError::from_io(&error, Some(&self.path), "directory lock path disappeared")
        })?;
        if !observed.file_type().is_dir()
            || directory_identity(&held) != self.identity
            || directory_identity(&observed) != self.identity
        {
            return Err(FsError::new(
                FsErrorCode::LockBroken,
                "directory lock path no longer names the acquired directory",
            )
            .with_path(&self.path));
        }
        self.modified_ms = modified_millis(&observed, &self.path)?;
        Ok(())
    }

    /// Releases only the directory this guard acquired. Renaming to a unique
    /// sideline closes the final check/delete race: a new waiter may claim the
    /// public name immediately, but this release can only remove its own inode.
    pub fn release(mut self) -> FsResult<()> {
        self.release_inner()
    }

    /// Reports a cleanup-only failure only after the acquired directory was
    /// moved aside and the moved identity was verified.
    pub fn release_classified(mut self) -> Result<(), DirectoryReleaseError> {
        self.release_inner_classified()
    }
    fn release_inner(&mut self) -> FsResult<()> {
        self.release_inner_classified().map_err(DirectoryReleaseError::into_error)
    }
    fn release_inner_classified(&mut self) -> Result<(), DirectoryReleaseError> {
        self.release_inner_with(|path|fs::remove_dir(path))
    }
    fn release_inner_with(&mut self, remove: impl FnMut(&Path)->io::Result<()>) -> Result<(), DirectoryReleaseError> {
        self.release_inner_hooked(|_| {}, remove)
    }
    /// `after_sideline` runs between the sideline rename and its inspection; tests use it to
    /// replay a contender's rename landing in that instant.
    fn release_inner_hooked(&mut self, mut after_sideline: impl FnMut(&Path), mut remove: impl FnMut(&Path)->io::Result<()>) -> Result<(), DirectoryReleaseError> {
        let preflight = (|| -> FsResult<Option<PathBuf>> {
            let Some(handle) = self.handle.take() else { return Ok(None) };
            let held = handle.metadata().map_err(|error| FsError::from_io(&error, Some(&self.path), "could not inspect directory lock handle"))?;
            let observed = fs::symlink_metadata(&self.path).map_err(|error| FsError::from_io(&error, Some(&self.path), "directory lock path disappeared"))?;
            let unchanged = observed.file_type().is_dir() && directory_identity(&held) == self.identity && directory_identity(&observed) == self.identity && modified_millis(&observed, &self.path)? == self.modified_ms;
            if !unchanged {return Err(FsError::new(FsErrorCode::LockBroken,"directory lock ownership evidence changed before release").with_path(&self.path));}
            drop(self.delete_on_close_sentinel.take());
            // From here on this holder holds nothing (see below), so a contender may already have
            // taken the empty folder over.
            let holds_more = match lock_folder_holds_more_than_a_closing_lease(&self.path) {
                Ok(holds_more) => holds_more,
                Err(error) if error.code == FsErrorCode::NotFound => return Ok(None),
                Err(error) => return Err(error),
            };
            if holds_more {return Err(FsError::new(FsErrorCode::LockBroken,"directory lock is not empty; refusing to erase foreign evidence").with_path(&self.path));}
            drop(handle);
            let aside=directory_sideline(&self.path,"release");
            // Execution 36 (1.1.78.6 pre2, 4 workers started within a second): since the lease file
            // closed this holder holds nothing. The folder is empty and nothing in it is open, so on
            // Windows any contender may take it over at once (`inspect_contended_directory_lock`),
            // and Windows renames the object a contender opened, so its rename can land before or
            // after ours. Whatever that race leaves is not a failure of this release: the public
            // name was freed, or still names an empty folder nobody holds, which the next contender
            // reclaims. A live holder's folder cannot be renamed here (its lease file denies it), so
            // moving a contender's folder that has no lease file yet is undone and harms nobody.
            match crate::atomic::move_entry(&self.path,&aside) {
                Ok(()) => {}
                Err(error) if error.kind()==io::ErrorKind::NotFound => return Ok(None),
                // A contender has the folder open for its own rename or inspection. The folder stays
                // empty and unheld under the public name, which Windows contenders reclaim at once.
                Err(_) if cfg!(windows) => return Ok(None),
                Err(error) => return Err(FsError::from_io(&error,Some(&self.path),"could not sideline directory lock")),
            }
            after_sideline(&aside);
            let moved=match fs::symlink_metadata(&aside) {
                Ok(moved)=>moved,
                Err(error) if vanished(&error)=>return Ok(None),
                Err(error)=>return Err(FsError::from_io(&error,Some(&aside),"could not inspect sidelined directory lock")),
            };
            if directory_identity(&moved)!=self.identity {restore_directory(&aside,&self.path);return Ok(None);}
            Ok(Some(aside))
        })().map_err(DirectoryReleaseError::Uncertain)?;
        if let Some(aside)=preflight {
            // n11697: the public name is already free and the sidelined folder
            // is ours; on Windows it can be busy for a moment after release.
            let deadline = Instant::now() + RELEASE_SETTLE;
            loop {
                match remove(&aside) {
                    Ok(()) => break,
                    // Already gone: a contender's reclaim took the empty folder (see above).
                    Err(error) if error.kind() == io::ErrorKind::NotFound => break,
                    Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                    Err(error) => return Err(DirectoryReleaseError::CleanupOnly(FsError::from_io(&error,Some(&aside),"could not remove released directory lock"))),
                }
            }
        }
        Ok(())
    }
}

impl Drop for DirectoryLockGuard {
    fn drop(&mut self) {
        let _ = self.release_inner();
    }
}

/// Makes one non-blocking attempt to acquire a `proper-lockfile`-compatible
/// empty directory. `Ok(None)` means a current or legacy holder is present.
/// A stale empty directory is moved aside and reclaimed exactly once.
pub fn try_acquire_directory(
    lock_path: &Path,
    now_ms: i64,
    stale_ms: u64,
) -> FsResult<Option<DirectoryLockGuard>> {
    match create_directory_guard(lock_path, now_ms) {
        Ok(guard) => return Ok(Some(guard)),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => {
            return Err(FsError::from_io(
                &error,
                Some(lock_path),
                "could not create directory lock",
            ))
        }
    }

    inspect_contended_directory_lock(lock_path, now_ms, stale_ms)
}

fn inspect_contended_directory_lock(
    lock_path: &Path,
    now_ms: i64,
    stale_ms: u64,
) -> FsResult<Option<DirectoryLockGuard>> {
    let judged = match fs::symlink_metadata(lock_path) {
        Ok(metadata) => metadata,
        // The peer may release after create_dir reported AlreadyExists.
        // Return to the caller's bounded acquisition loop: only a subsequent
        // atomic create can grant ownership, never this observation of absence.
        Err(error) if vanished(&error) => return Ok(None),
        Err(error) => return Err(FsError::from_io(
            &error, Some(lock_path), "could not inspect existing lock",
        )),
    };
    if judged.file_type().is_file() {
        // Pre-directory Codevalanche releases used a file here. The TypeScript
        // migration reader still decides whether that recorded owner is alive;
        // native acquisition must neither erase it nor misreport corruption.
        return Ok(None);
    }
    if !judged.file_type().is_dir() {
        return Err(FsError::new(
            FsErrorCode::LockBroken,
            "lock path is neither a legacy file nor a directory lock",
        )
        .with_path(lock_path));
    }
    refuse_permanent_share_lease_namespace(lock_path)?;
    let judged_mtime = modified_millis(&judged, lock_path)?;
    let age_ms = now_ms.saturating_sub(judged_mtime);
    let young = age_ms < 0 || u64::try_from(age_ms).unwrap_or(u64::MAX) < stale_ms;
    // Execution 36: on Windows a live holder keeps the directory open, which denies the sideline
    // rename below, so the rename itself tells a live holder from a dead one, at any age. Waiting
    // for the age refused every save behind a crashed holder's lock for `stale_ms` (30 s for the
    // task list), and forever under a clock that the holder's own writes keep in the future.
    // Elsewhere nothing holds the directory, so the age stays the only evidence.
    if young && !cfg!(windows) {
        return Ok(None);
    }

    let aside = directory_sideline(lock_path, "stale");
    match crate::atomic::move_entry(lock_path, &aside) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return create_directory_guard(lock_path, now_ms).map(Some).or_else(|error| {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    Ok(None)
                } else {
                    Err(FsError::from_io(
                        &error,
                        Some(lock_path),
                        "could not create directory lock after peer release",
                    ))
                }
            });
        }
        // A live native holder denies this rename on Windows. A racing old
        // holder may also refresh the directory before the rename reaches it.
        Err(_) => return Ok(None),
    }

    // The mirror of the release race: a releasing holder or another contender renamed the folder
    // after ours (Windows renames the opened object), so it is no longer at our sideline. This
    // attempt lost the race; nothing here is ours to touch.
    let moved = match fs::symlink_metadata(&aside) {
        Ok(moved) => moved,
        Err(error) if vanished(&error) => return Ok(None),
        Err(error) => {
            return Err(FsError::from_io(&error, Some(&aside), "could not inspect stale directory lock"))
        }
    };
    if directory_identity(&moved) != directory_identity(&judged)
        || modified_millis(&moved, &aside)? != judged_mtime
    {
        restore_directory(&aside, lock_path);
        return Ok(None);
    }
    // The rename succeeded, so no live native holder has this directory open
    // (its directory handle denies the rename on Windows). A lease sentinel
    // still inside is a dead holder's: delete-on-close never ran because the
    // machine lost power or crashed. That file is ours, not foreign evidence;
    // refusing it wedged the lock (and every save behind it) for good.
    let emptied = match remove_dead_holder_lease(&aside) {
        Ok(emptied) => emptied,
        // Carried away by a racing rename of the same folder (see above): not ours any more.
        Err(error)
            if error.code == FsErrorCode::NotFound
                || (cfg!(windows) && error.code == FsErrorCode::PermissionDenied) =>
        {
            return Ok(None)
        }
        Err(error) => return Err(error),
    };
    if !emptied {
        restore_directory(&aside, lock_path);
        return Err(FsError::new(
            FsErrorCode::LockBroken,
            "stale directory lock is not empty; refusing to erase foreign evidence",
        )
        .with_path(lock_path));
    }
    match fs::remove_dir(&aside) {
        Ok(()) => {}
        Err(error) if vanished(&error) => return Ok(None),
        Err(error) => {
            return Err(FsError::from_io(&error, Some(&aside), "could not remove stale directory lock"))
        }
    }
    match create_directory_guard(lock_path, now_ms) {
        Ok(guard) => Ok(Some(guard)),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        Err(error) => Err(FsError::from_io(
            &error,
            Some(lock_path),
            "could not create directory lock after reclaim",
        )),
    }
}

fn refuse_permanent_share_lease_namespace(lock_path: &Path) -> FsResult<()> {
    let marker = lock_path.join(PERMANENT_SHARE_LEASE_PROTOCOL_FILE);
    match fs::symlink_metadata(&marker) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Ok(_) => Err(FsError::new(
            FsErrorCode::LockBroken,
            "permanent share-lease namespace is not a stale directory lock",
        )
        .with_path(lock_path)),
        Err(error) => Err(FsError::new(
            FsErrorCode::LockBroken,
            "permanent share-lease namespace marker could not be inspected",
        )
        .with_path(lock_path)
        .with_os(&error)),
    }
}

const NATIVE_LEASE_SENTINEL: &str = ".creator-native-lease";

/// `Ok(true)` when the sidelined stale directory is now empty: it held nothing,
/// or only a dead holder's lease sentinel, which is removed. `Ok(false)` when
/// anything else is inside (nothing is touched then), or when the sentinel
/// cannot be removed because something still holds it open.
fn remove_dead_holder_lease(aside: &Path) -> FsResult<bool> {
    let entries = fs::read_dir(aside)
        .map_err(|error| {
            FsError::from_io(&error, Some(aside), "could not inspect directory lock contents")
        })?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<io::Result<Vec<_>>>()
        .map_err(|error| {
            FsError::from_io(&error, Some(aside), "could not inspect directory lock entry")
        })?;
    match entries.as_slice() {
        [] => Ok(true),
        [only] if only == NATIVE_LEASE_SENTINEL => {
            let sentinel = aside.join(NATIVE_LEASE_SENTINEL);
            let is_plain_file = fs::symlink_metadata(&sentinel)
                .map(|metadata| metadata.file_type().is_file())
                .unwrap_or(false);
            Ok(is_plain_file && fs::remove_file(&sentinel).is_ok())
        }
        _ => Ok(false),
    }
}

/// Execution 36: a lock folder a peer just renamed or removed. Windows reports a folder whose
/// removal is still pending (another handle was open when it was removed) as "access denied" for
/// a moment, then not found. Either way the folder is gone from this attempt's point of view.
fn vanished(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
        || (cfg!(windows) && error.kind() == io::ErrorKind::PermissionDenied)
}

fn create_directory_guard(lock_path: &Path, now_ms: i64) -> io::Result<DirectoryLockGuard> {
    fs::create_dir(lock_path).map_err(|error| {
        // Windows answers "path not found" while a peer's rename of this very name is in flight,
        // and "access denied" while a peer's removed folder still holds the name (several
        // workers starting at once). The parent is there, so the name is contended.
        if vanished(&error) && lock_path.parent().is_some_and(|parent| parent.is_dir())
        {
            io::Error::from(io::ErrorKind::AlreadyExists)
        } else {
            error
        }
    })?;
    let mut lost_to_contender = false;
    let result = (|| {
        // A contender may sideline the directory in the instant before this handle exists (it
        // cannot tell a holder that has not opened it yet from a dead one): then this attempt
        // simply lost the race, exactly as if the directory had already been there.
        let handle = open_directory_handle(lock_path).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                lost_to_contender = true;
                io::Error::from(io::ErrorKind::AlreadyExists)
            } else {
                error
            }
        })?;
        // Execution 36: the directory handle only reads and writes attributes, and Windows does
        // not apply sharing rules to such a handle, so it does not stop a contender's rename. The
        // lease file inside does: Windows refuses to rename a folder with an open file in it. Until
        // that file exists a contender may still take the folder over (and even create a new one in
        // its place), so the lease file must land in this attempt's own folder, which is checked
        // once it exists; otherwise this attempt lost the race and touches nothing.
        let delete_on_close_sentinel = create_delete_on_close_sentinel(lock_path).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                lost_to_contender = true;
                io::Error::from(io::ErrorKind::AlreadyExists)
            } else {
                error
            }
        })?;
        if delete_on_close_sentinel.is_some() {
            let ours = directory_identity(&handle.metadata()?);
            let named = fs::symlink_metadata(lock_path).map(|observed| directory_identity(&observed));
            if named.ok() != Some(ours) {
                lost_to_contender = true;
                return Err(io::Error::from(io::ErrorKind::AlreadyExists));
            }
        }
        set_handle_modified_ms_io(&handle, now_ms)?;
        let metadata = handle.metadata()?;
        Ok(DirectoryLockGuard {
            path: lock_path.to_path_buf(),
            handle: Some(handle),
            delete_on_close_sentinel,
            identity: directory_identity(&metadata),
            modified_ms: system_time_to_millis(metadata.modified()?).unwrap_or(now_ms),
        })
    })();
    // A folder that was moved away before this attempt opened it is not at `lock_path` any more:
    // what is there now belongs to someone else.
    if result.is_err() && !lost_to_contender {
        let _ = fs::remove_dir(lock_path);
    }
    result
}

#[cfg(windows)]
fn create_delete_on_close_sentinel(lock_path: &Path) -> io::Result<Option<File>> {
    use std::os::windows::fs::OpenOptionsExt as _;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
    let sentinel_path = lock_path.join(NATIVE_LEASE_SENTINEL);
    crate::atomic::open_with_options(&sentinel_path, |options| {
        options
            .read(true)
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ)
            .attributes(FILE_ATTRIBUTE_HIDDEN)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE);
    })
    .map(Some)
}

#[cfg(not(windows))]
fn create_delete_on_close_sentinel(_lock_path: &Path) -> io::Result<Option<File>> {
    Ok(None)
}

fn open_directory_handle(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x0000_0100;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_SHARE_WRITE: u32 = 0x0000_0002;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        options
            .access_mode(FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
    }
    options.open(path)
}

#[cfg(test)]
fn set_directory_modified_ms(path: &Path, now_ms: i64) -> FsResult<()> {
    let handle = open_directory_handle(path).map_err(|error| {
        FsError::from_io(&error, Some(path), "could not open directory lock for heartbeat")
    })?;
    set_handle_modified_ms(&handle, now_ms, path)
}

fn set_handle_modified_ms(handle: &File, now_ms: i64, path: &Path) -> FsResult<()> {
    set_handle_modified_ms_io(handle, now_ms).map_err(|error| {
        FsError::from_io(&error, Some(path), "could not refresh directory lock heartbeat")
    })
}

fn set_handle_modified_ms_io(handle: &File, now_ms: i64) -> io::Result<()> {
    let millis = u64::try_from(now_ms)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "negative lock timestamp"))?;
    let modified = UNIX_EPOCH
        .checked_add(Duration::from_millis(millis))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "lock timestamp overflow"))?;
    handle.set_times(FileTimes::new().set_modified(modified))
}

fn modified_millis(metadata: &Metadata, path: &Path) -> FsResult<i64> {
    metadata.modified().ok().and_then(system_time_to_millis).ok_or_else(|| {
        FsError::new(FsErrorCode::LockBroken, "directory lock mtime is unreadable").with_path(path)
    })
}

/// n11697: how long a release waits for Windows to let go of the lease file
/// it just closed, or of the sidelined folder it removes. Bounded: past it the
/// release reports exactly what it did before.
const RELEASE_SETTLE: Duration = Duration::from_millis(500);

/// Whether a lock folder holds anything besides this holder's own lease file,
/// which a release has just closed (delete-on-close) and Windows may still
/// list for a moment while another program has it open. Anything else is
/// foreign evidence at once; a lease still listed past `RELEASE_SETTLE` is
/// reported as before.
fn lock_folder_holds_more_than_a_closing_lease(path: &Path) -> FsResult<bool> {
    let deadline = Instant::now() + RELEASE_SETTLE;
    loop {
        let entries = fs::read_dir(path)
            .map_err(|error| FsError::from_io(&error, Some(path), "could not inspect directory lock contents"))?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<io::Result<Vec<_>>>()
            .map_err(|error| FsError::from_io(&error, Some(path), "could not inspect directory lock entry"))?;
        match entries.as_slice() {
            [] => return Ok(false),
            [only] if only == NATIVE_LEASE_SENTINEL && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(10));
            }
            _ => return Ok(true),
        }
    }
}

fn directory_sideline(path: &Path, action: &str) -> PathBuf {
    let sequence = DIRECTORY_SIDELINE_SEQUENCE.fetch_add(1, AtomicOrdering::Relaxed);
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{action}-{}-{sequence}", std::process::id()));
    path.with_file_name(name)
}

fn restore_directory(aside: &Path, path: &Path) {
    if !path.exists() {
        let _ = crate::atomic::move_entry(aside, path);
    }
}

/// Takes the lock, waiting up to `limits.lock_wait_ms` for a peer to finish.
///
/// `now_ms` is the caller's clock, used for the recorded heartbeat and for the
/// staleness judgement. It is read once and reused for every retry in this
/// call, so the decision "was this lock stale?" is reproducible from the
/// arguments alone rather than from how long the wait happened to take.
///
/// Returns [`FsErrorCode::LockBusy`] naming the current holder when the budget
/// runs out, and [`FsErrorCode::LockBroken`] immediately — without waiting —
/// when the lock file exists but cannot be read as a lock.
pub fn acquire(
    lock_path: &Path,
    label: &str,
    now_ms: i64,
    limits: &FsLimits,
) -> FsResult<LockGuard> {
    let started = Instant::now();
    let budget = Duration::from_millis(limits.lock_wait_ms);
    let mut backoff_ms = BACKOFF_START_MS;
    let mut immediate_retries = 0_u32;

    loop {
        match create_locked(lock_path, label, now_ms) {
            Ok(guard) => return Ok(guard),
            Err(Attempt::Fatal(error)) => return Err(error),
            Err(Attempt::Held) => {}
        }

        // A `LockBroken` here is deliberately not retried: an unreadable lock
        // will still be unreadable in ten seconds, and the caller needs to see
        // the real reason rather than a timeout that hides it.
        let sighting = probe(lock_path)?;
        let progressed = match &sighting {
            None => true,
            Some(seen) => seen.reclaimable(now_ms, limits) && reclaim(lock_path, &seen.raw),
        };
        if progressed && immediate_retries < MAX_IMMEDIATE_RETRIES {
            immediate_retries += 1;
            continue;
        }

        let elapsed = started.elapsed();
        if elapsed >= budget {
            return Err(busy_error(lock_path, sighting.as_ref()));
        }
        thread::sleep((budget - elapsed).min(Duration::from_millis(backoff_ms)));
        backoff_ms = (backoff_ms * 2).min(BACKOFF_CAP_MS);
    }
}

/// One attempt, no waiting, no reclamation.
///
/// For callers that have something better to do than block — a UI thread
/// deciding whether to grey out a button. Reclamation is absent on purpose:
/// stealing a lock is a decision that needs a staleness budget, and this
/// function is not given one. `Ok(None)` therefore means "someone holds it
/// right now", including a holder who died five minutes ago; use [`acquire`]
/// when you need that case resolved.
pub fn try_acquire(lock_path: &Path, label: &str, now_ms: i64) -> FsResult<Option<LockGuard>> {
    match create_locked(lock_path, label, now_ms) {
        Ok(guard) => Ok(Some(guard)),
        Err(Attempt::Fatal(error)) => Err(error),
        Err(Attempt::Held) => {
            // Surface an unreadable lock rather than reporting a plain "busy"
            // that a polling caller would retry forever.
            let _ = probe(lock_path)?;
            Ok(None)
        }
    }
}

/// Reads the recorded holder without attempting to take the lock.
///
/// `Ok(None)` means no owner is recorded — either there is no lock file, or
/// there is one whose record never reached the disk. An unreadable lock file is
/// [`FsErrorCode::LockBroken`], never a silent `None`, because "nobody holds
/// this" is the one answer that must not be produced by a parse failure.
pub fn read_owner(lock_path: &Path) -> FsResult<Option<LockOwner>> {
    Ok(probe(lock_path)?.and_then(|seen| seen.record).map(|record| record.owner))
}

/// Whether a recorded holder must be presumed to still be running.
///
/// Conservative by construction. Without `unsafe` there is no process-query
/// call available, so this returns `true` for any pid it cannot rule out:
///
/// * pid `0` is dead. It is the System Idle Process on Windows and the caller's
///   own process group on Unix — neither can ever be the Codevalanche process that
///   took this lock, so a recorded `0` is an empty claim, not a stranger.
/// * this process is alive, trivially and provably.
/// * on Linux, `/proc/<pid>` answers exactly, using nothing but `std`.
/// * everywhere else — Windows included — the answer is `true`.
///
/// The asymmetry is the point. A false "alive" costs a delayed reclaim; a false
/// "dead" costs two writers on one root. On Windows the reclaim path does not
/// depend on this answer alone: see [`reclaim`], where the OS itself refuses to
/// move a live holder's lock file.
pub fn is_process_alive(pid: u32) -> bool {
    !matches!(liveness(pid), Liveness::Dead)
}

fn liveness(pid: u32) -> Liveness {
    if pid == 0 {
        return Liveness::Dead;
    }
    if pid == std::process::id() {
        return Liveness::Alive;
    }
    platform_liveness(pid)
}

#[cfg(target_os = "linux")]
fn platform_liveness(pid: u32) -> Liveness {
    if Path::new(&format!("/proc/{pid}")).is_dir() {
        Liveness::Alive
    } else {
        Liveness::Dead
    }
}

#[cfg(not(target_os = "linux"))]
fn platform_liveness(_pid: u32) -> Liveness {
    Liveness::Unknown
}

impl Sighting {
    /// Whether reclamation may be *attempted* against this lock.
    ///
    /// Age is the first gate on platforms where rename cannot prove liveness:
    /// a heartbeat inside `lock_stale_ms` means the holder was running moments
    /// ago. A heartbeat in the future — a skewed clock, or a peer whose
    /// `now_ms` runs ahead of ours — is not age at all and never justifies a
    /// steal.
    ///
    /// Liveness is the second gate, and it is where the three-valued
    /// [`Liveness`] earns its existence:
    ///
    /// * `Alive` refuses, permanently. A process we can *prove* is running
    ///   keeps its lock no matter how long it has been quiet.
    /// * `Dead` permits. We proved the holder is gone.
    /// * `Unknown` on Windows permits the attempt immediately and decides
    ///   nothing. The decision moves to [`reclaim`], where the rename is
    ///   refused by the kernel while the holder lives and succeeds only once
    ///   its handles are closed — evidence, not a guess, and stronger than a
    ///   heartbeat quarantine. On platforms where an open file does not block
    ///   rename, `Unknown` still requires age.
    ///
    /// A record-less file (a crash between create and first write) has no pid
    /// to consult. Windows can again use the live handle's delete-sharing
    /// denial immediately; elsewhere age remains its only gate.
    fn reclaimable(&self, now_ms: i64, limits: &FsLimits) -> bool {
        #[cfg(windows)]
        {
            match &self.record {
                Some(record) if liveness(record.owner.pid) == Liveness::Unknown => return true,
                None => return true,
                _ => {}
            }
        }

        let Ok(age_ms) = u64::try_from(now_ms.saturating_sub(self.heartbeat_ms)) else {
            // The heartbeat is in the future: a clock skew, or a holder that
            // started after us. Never reclaim on the strength of that.
            return false;
        };
        if age_ms < limits.lock_stale_ms {
            return false;
        }
        match &self.record {
            Some(record) => liveness(record.owner.pid) != Liveness::Alive,
            None => true,
        }
    }
}

/// Moves a stale lock aside so the name can be claimed again.
///
/// The rename, not the delete, is what makes concurrent reclamation safe. Two
/// reclaimers can both decide a lock is stale; only one of them can rename it,
/// and even if both somehow reach the `create_new` that follows, that call is
/// the real arbiter and exactly one of them wins it. Deleting in place would
/// give both a clear field and let both create their own lock in sequence.
///
/// Two further hazards are closed here:
///
/// * **Stomping a fresh lock.** A reclaimer that judged the file stale, then
///   paused while the holder released and a third process took the lock, would
///   rename away a brand-new lock. So the moved file is compared against the
///   bytes that were actually judged, and put back if they differ.
/// * **A live holder on Windows.** The holder's own handle denies delete
///   sharing, so the rename fails with a sharing violation and this returns
///   `false`. That is the strongest liveness evidence available to this crate
///   on the platform where [`is_process_alive`] is blind, and it is enforced by
///   the kernel rather than inferred.
///
/// Returns `true` when the name is now free to race for.
fn reclaim(lock_path: &Path, judged: &[u8]) -> bool {
    let aside = stale_sibling(lock_path);
    match crate::atomic::move_entry(lock_path, &aside) {
        Ok(()) => {}
        // Someone else already cleared it; the name is free either way.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    }

    let moved = match fs::read(&aside) {
        Ok(bytes) => bytes,
        Err(_) => {
            restore(&aside, lock_path);
            return false;
        }
    };
    if moved != judged {
        restore(&aside, lock_path);
        return false;
    }

    // Best effort: the sideline copy is evidence, not state. A leftover
    // `.stale` file is overwritten by the next reclaim and never consulted.
    let _ = fs::remove_file(&aside);
    true
}

fn restore(aside: &Path, lock_path: &Path) {
    if crate::atomic::move_entry(aside, lock_path).is_err() {
        // Someone claimed the name while we held the file aside. Their lock is
        // the live one; ours is a copy of a corpse.
        let _ = fs::remove_file(aside);
    }
}

fn stale_sibling(lock_path: &Path) -> PathBuf {
    let mut name = lock_path.file_name().unwrap_or_default().to_os_string();
    name.push(STALE_SUFFIX);
    lock_path.with_file_name(name)
}

/// The single atomic claim, plus the record that makes the claim legible.
fn create_locked(lock_path: &Path, label: &str, now_ms: i64) -> Result<LockGuard, Attempt> {
    let open = || crate::atomic::open_with_options(lock_path, |options| {
        options.write(true).read(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt as _;
            // FILE_SHARE_READ and nothing else: peers may read the record to find
            // out who holds the root, but no peer can rename or delete this file
            // while this process lives. That is what makes a stale-reclaim safe
            // against a holder whose pid we cannot query.
            const FILE_SHARE_READ: u32 = 0x0000_0001;
            options.share_mode(FILE_SHARE_READ);
        }
    });

    let mut opened = open();
    // Execution 36: a holder that just released leaves its file delete-pending for a moment on
    // Windows; creating it then answers access denied although the file is already gone by the
    // time `exists()` looks. That is the release in flight, not an unwritable directory, so the
    // create is retried briefly before the denial is believed.
    let mut pause = std::time::Duration::from_millis(1);
    for _ in 0..8 {
        match &opened {
            Err(error) if cfg!(windows) && error.kind() == io::ErrorKind::PermissionDenied && !lock_path.exists() => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(std::time::Duration::from_millis(20));
                opened = open();
            }
            _ => break,
        }
    }
    let file = match opened {
        Ok(file) => file,
        Err(error) => {
            let held = error.kind() == io::ErrorKind::AlreadyExists
                // NTFS answers a losing `create_new` with ERROR_FILE_EXISTS
                // even when the winner holds the file with a restrictive share
                // mode (measured, not assumed). Network redirectors are not so
                // consistent and can report a sharing violation instead, so a
                // permission failure against a lock file that demonstrably
                // exists is read as contention — the caller gets `LockBusy`
                // naming the holder rather than a bare "access denied". A
                // permission failure with no file there is the real thing: an
                // unwritable directory, which no amount of waiting fixes.
                || (error.kind() == io::ErrorKind::PermissionDenied && lock_path.exists());
            return Err(if held {
                Attempt::Held
            } else {
                Attempt::Fatal(FsError::from_io(
                    &error,
                    Some(lock_path),
                    "could not create lock file",
                ))
            });
        }
    };

    let owner = LockOwner { pid: std::process::id(), started_ms: now_ms, label: label.to_owned() };
    let record = LockRecord { owner: owner.clone(), heartbeat_ms: now_ms };
    if let Err(error) = write_record(&file, &record, lock_path) {
        // We own the name and cannot describe ourselves in it. Leaving it would
        // fence the root off from everyone, including us.
        drop(file);
        let _ = fs::remove_file(lock_path);
        return Err(Attempt::Fatal(error));
    }

    Ok(LockGuard { path: lock_path.to_path_buf(), owner, file: Some(file), release_attempted: false })
}

/// Overwrites the record in place and forces it to the platter.
///
/// `set_len` after the write because a heartbeat can be shorter than what it
/// replaces, and a half-overwritten record is a lock nobody can read. The
/// `sync_all` is the durability promise: a lock file that outlives a power cut
/// with an unreadable body would wedge the root permanently, which is a worse
/// outcome than losing the lock file entirely.
fn write_record(file: &File, record: &LockRecord, lock_path: &Path) -> FsResult<()> {
    let mut json = serde_json::to_vec(record).map_err(|error| {
        FsError::new(FsErrorCode::Io, format!("could not encode lock record: {error}"))
            .with_path(lock_path)
    })?;
    json.push(b'\n');

    let mut handle = file;
    handle
        .seek(SeekFrom::Start(0))
        .map_err(|error| FsError::from_io(&error, Some(lock_path), "could not rewind lock file"))?;
    handle.write_all(&json).map_err(|error| {
        FsError::from_io(&error, Some(lock_path), "could not write lock record")
    })?;
    file.set_len(json.len() as u64).map_err(|error| {
        FsError::from_io(&error, Some(lock_path), "could not truncate lock file")
    })?;
    file.sync_all()
        .map_err(|error| FsError::from_io(&error, Some(lock_path), "could not flush lock record"))
}

/// Looks at the lock path once and classifies what is there.
fn probe(lock_path: &Path) -> FsResult<Option<Sighting>> {
    let mut file = match File::open(lock_path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(FsError::from_io(&error, Some(lock_path), "could not read lock file"))
        }
    };

    let metadata = file
        .metadata()
        .map_err(|error| FsError::from_io(&error, Some(lock_path), "could not stat lock file"))?;
    if metadata.len() > LOCK_RECORD_MAX_BYTES {
        return Err(FsError::new(
            FsErrorCode::LockBroken,
            format!(
                "lock file is {} bytes; a lock record is never larger than {LOCK_RECORD_MAX_BYTES}",
                metadata.len()
            ),
        )
        .with_path(lock_path));
    }
    let mtime_ms = metadata.modified().ok().and_then(system_time_to_millis).unwrap_or(0);

    let mut raw = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut raw)
        .map_err(|error| FsError::from_io(&error, Some(lock_path), "could not read lock file"))?;

    // Empty means "created, then the process died before it could say who it
    // was" — a real outcome of a power cut, since the directory entry is
    // journalled ahead of the data. It is incomplete, not corrupt, and its
    // mtime is the only bound on its age that survived.
    if raw.iter().all(u8::is_ascii_whitespace) {
        return Ok(Some(Sighting { raw, record: None, heartbeat_ms: mtime_ms }));
    }

    let record: LockRecord = serde_json::from_slice(&raw).map_err(|error| {
        FsError::new(
            FsErrorCode::LockBroken,
            format!("lock file is not a readable lock record: {error}"),
        )
        .with_path(lock_path)
    })?;
    let heartbeat_ms = record.heartbeat_ms;
    Ok(Some(Sighting { raw, record: Some(record), heartbeat_ms }))
}

fn busy_error(lock_path: &Path, sighting: Option<&Sighting>) -> FsError {
    let detail = match sighting {
        Some(seen) => match &seen.record {
            Some(record) => {
                format!("lock is held by pid {} ({})", record.owner.pid, record.owner.label)
            }
            None => "a lock file with no owner record is in the way".to_owned(),
        },
        None => "the lock kept being taken by another waiter".to_owned(),
    };
    FsError::new(FsErrorCode::LockBusy, detail).with_path(lock_path)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};
    use std::time::SystemTime;

    use super::*;

    /// A temp directory that removes itself even when a test panics.
    struct Scratch {
        dir: PathBuf,
    }

    impl Scratch {
        fn new(test: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("codevalanche-fs-journal-lock-{test}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("create scratch directory");
            Self { dir }
        }

        fn lock_path(&self) -> PathBuf {
            self.dir.join("root.lock")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn limits_waiting(ms: u64) -> FsLimits {
        FsLimits { lock_wait_ms: ms, ..FsLimits::TINY }
    }

    fn write_fixture(path: &Path, pid: u32, label: &str, heartbeat_ms: i64) {
        let json = format!(
            "{{\"pid\":{pid},\"startedMs\":0,\"label\":\"{label}\",\"heartbeatMs\":{heartbeat_ms}}}\n"
        );
        fs::write(path, json).expect("write lock fixture");
    }

    fn wall_now_ms() -> i64 {
        system_time_to_millis(SystemTime::now()).expect("clock")
    }

    #[test]
    fn acquire_records_the_owner_and_release_removes_the_file() {
        let scratch = Scratch::new("roundtrip");
        let path = scratch.lock_path();

        let guard = acquire(&path, "codevalanche-desktop", 1_000, &FsLimits::TINY).expect("acquire");
        assert_eq!(guard.owner().pid, std::process::id());
        assert_eq!(guard.owner().label, "codevalanche-desktop");
        assert_eq!(guard.owner().started_ms, 1_000);
        assert_eq!(guard.path(), path.as_path());
        assert!(path.exists());

        let seen = read_owner(&path).expect("read owner").expect("some owner");
        assert_eq!(&seen, guard.owner());

        guard.release().expect("release");
        assert!(!path.exists());
        assert_eq!(read_owner(&path).expect("read owner"), None);
    }

    #[test]
    fn dropping_an_explicitly_released_guard_preserves_a_new_unwritten_claim() {
        let scratch = Scratch::new("release-new-claim");
        let path = scratch.lock_path();
        let mut first = acquire(&path, "first", 1_000, &FsLimits::TINY).unwrap();
        // Explicit release runs this method, then Rust drops the same guard.
        first.release_inner().unwrap();
        let next_claim = OpenOptions::new().write(true).create_new(true).open(&path).unwrap();
        drop(first);
        assert!(path.exists(), "old guard Drop removed a new holder's atomic claim");
        drop(next_claim);
    }

    #[test]
    fn dropping_an_explicitly_released_guard_preserves_an_identical_new_owner() {
        let scratch = Scratch::new("release-identical-owner");
        let path = scratch.lock_path();
        let mut first = acquire(&path, "same", 1_000, &FsLimits::TINY).unwrap();
        first.release_inner().unwrap();
        let next = acquire(&path, "same", 1_000, &FsLimits::TINY).unwrap();
        drop(first);
        assert!(path.exists(), "owner fields are not a unique acquisition identity");
        next.release().unwrap();
    }

    #[test]
    fn the_record_is_camel_case_json_with_a_heartbeat() {
        let scratch = Scratch::new("wireform");
        let path = scratch.lock_path();
        let guard = acquire(&path, "dev-server", 4_242, &FsLimits::TINY).expect("acquire");

        let text = fs::read_to_string(&path).expect("read lock file");
        assert!(text.contains("\"startedMs\":4242"), "unexpected record: {text}");
        assert!(text.contains("\"heartbeatMs\":4242"), "unexpected record: {text}");
        assert!(text.contains("\"label\":\"dev-server\""), "unexpected record: {text}");

        guard.heartbeat(9_999).expect("heartbeat");
        let refreshed = probe(&path).expect("probe").expect("sighting");
        assert_eq!(refreshed.heartbeat_ms, 9_999);
        // The heartbeat refreshes freshness without rewriting identity.
        assert_eq!(refreshed.record.expect("record").owner.started_ms, 4_242);
    }

    #[test]
    fn a_second_acquire_waits_its_budget_then_names_the_holder() {
        let scratch = Scratch::new("busy");
        let path = scratch.lock_path();
        let held = acquire(&path, "first-holder", 500, &FsLimits::TINY).expect("acquire");

        let budget_ms = 250;
        let started = Instant::now();
        let error = acquire(&path, "second", 500, &limits_waiting(budget_ms))
            .expect_err("second acquire must fail");
        let elapsed = started.elapsed();

        assert_eq!(error.code, FsErrorCode::LockBusy);
        assert!(
            error.detail.contains(&format!("pid {}", std::process::id())),
            "detail must name the owner pid: {}",
            error.detail
        );
        assert!(
            error.detail.contains("first-holder"),
            "detail must name the label: {}",
            error.detail
        );
        assert_eq!(error.path_buf(), Some(path.clone()));

        // It really waited, and it really stopped waiting.
        assert!(elapsed >= Duration::from_millis(100), "returned too early: {elapsed:?}");
        assert!(elapsed < Duration::from_secs(5), "wait was not bounded: {elapsed:?}");

        held.release().expect("release");
    }

    #[test]
    fn try_acquire_reports_none_instead_of_waiting() {
        let scratch = Scratch::new("tryacquire");
        let path = scratch.lock_path();

        let first = try_acquire(&path, "holder", 0).expect("try_acquire").expect("first wins");
        let started = Instant::now();
        let second = try_acquire(&path, "waiter", 0).expect("try_acquire");
        assert!(second.is_none());
        assert!(started.elapsed() < Duration::from_millis(500), "try_acquire must not wait");

        drop(first);
        assert!(try_acquire(&path, "after", 0).expect("try_acquire").is_some());
    }

    #[test]
    fn a_stale_lock_owned_by_a_dead_pid_is_reclaimed() {
        let scratch = Scratch::new("reclaimdead");
        let path = scratch.lock_path();
        write_fixture(&path, 0, "corpse", 0);

        let limits = FsLimits::TINY;
        let guard = acquire(&path, "reclaimer", 1_000_000, &limits).expect("reclaim and acquire");
        assert_eq!(guard.owner().pid, std::process::id());
        assert_eq!(guard.owner().label, "reclaimer");
        assert!(!stale_sibling(&path).exists(), "the sideline copy must be cleaned up");

        let seen = read_owner(&path).expect("read owner").expect("owner");
        assert_eq!(seen.label, "reclaimer");
    }

    #[test]
    fn a_stale_lock_owned_by_a_live_pid_is_never_reclaimed() {
        let scratch = Scratch::new("reclaimlive");
        let path = scratch.lock_path();
        // Ancient heartbeat, but the pid is this very process: provably alive.
        write_fixture(&path, std::process::id(), "slow-but-alive", 0);
        let before = fs::read(&path).expect("read fixture");

        let error = acquire(&path, "thief", 10_000_000, &limits_waiting(120))
            .expect_err("a live holder must not be robbed");
        assert_eq!(error.code, FsErrorCode::LockBusy);
        assert!(error.detail.contains("slow-but-alive"), "detail: {}", error.detail);
        assert_eq!(fs::read(&path).expect("read after"), before, "the lock file must be untouched");
    }

    #[test]
    fn an_unreadable_lock_is_broken_and_is_left_alone() {
        let scratch = Scratch::new("broken");
        let path = scratch.lock_path();
        fs::write(&path, b"{ this is not a lock record").expect("write garbage");

        let started = Instant::now();
        let error =
            acquire(&path, "waiter", 0, &FsLimits::TINY).expect_err("broken lock must refuse");
        assert_eq!(error.code, FsErrorCode::LockBroken);
        assert!(!error.code.is_transient(), "a broken lock must not look retryable");
        // It refuses at once rather than burning the wait budget on a file that
        // will never become readable.
        assert!(started.elapsed() < Duration::from_millis(200), "should not have waited");

        assert_eq!(read_owner(&path).expect_err("read_owner").code, FsErrorCode::LockBroken);
        assert_eq!(try_acquire(&path, "waiter", 0).expect_err("try").code, FsErrorCode::LockBroken);
        assert_eq!(
            fs::read(&path).expect("still there"),
            b"{ this is not a lock record",
            "an unreadable lock is never deleted: a live holder could be behind it"
        );
    }

    #[test]
    fn an_oversized_lock_file_is_broken_rather_than_read_into_memory() {
        let scratch = Scratch::new("oversize");
        let path = scratch.lock_path();
        fs::write(&path, vec![b'x'; (LOCK_RECORD_MAX_BYTES + 1) as usize]).expect("write blob");

        let error = read_owner(&path).expect_err("oversized lock");
        assert_eq!(error.code, FsErrorCode::LockBroken);
        assert!(error.detail.contains("bytes"), "detail: {}", error.detail);
    }

    #[test]
    fn dropping_the_guard_releases_the_lock() {
        let scratch = Scratch::new("drop");
        let path = scratch.lock_path();
        {
            let _guard = acquire(&path, "holder", 0, &FsLimits::TINY).expect("acquire");
            assert!(path.exists());
        }
        assert!(!path.exists(), "Drop must release");

        // A guard whose lock file is already gone must release cleanly and,
        // above all, must not panic while unwinding.
        let vanished = scratch.dir.join("vanished.lock");
        let orphan = LockGuard {
            path: vanished.clone(),
            owner: LockOwner { pid: std::process::id(), started_ms: 0, label: "orphan".into() },
            file: None,
            release_attempted: false,
        };
        orphan.release().expect("releasing a lock that is already gone is not a failure");
        drop(LockGuard {
            path: vanished,
            owner: LockOwner { pid: std::process::id(), started_ms: 0, label: "orphan".into() },
            file: None,
            release_attempted: false,
        });
    }

    #[cfg(windows)]
    #[test]
    fn windows_refuses_to_move_a_live_holders_lock() {
        // The claim the reclaim path leans on, asserted rather than assumed: on
        // Windows a live holder's open handle denies delete sharing, so neither
        // the rename that reclamation performs nor a delete can touch the lock
        // while its owner is running.
        let scratch = Scratch::new("winshare");
        let path = scratch.lock_path();
        let guard = acquire(&path, "live-holder", 0, &FsLimits::TINY).expect("acquire");

        assert!(fs::rename(&path, stale_sibling(&path)).is_err(), "rename must be refused");
        assert!(fs::remove_file(&path).is_err(), "delete must be refused");
        // Reading the record stays possible, so a waiter can still say who is
        // in the way.
        assert_eq!(read_owner(&path).expect("read").expect("owner").label, "live-holder");
        assert!(!reclaim(&path, b"anything"), "reclaim must fail against a live holder");
        assert!(path.exists());

        guard.release().expect("release");
    }

    #[test]
    fn release_refuses_to_delete_a_lock_that_now_belongs_to_someone_else() {
        let scratch = Scratch::new("stolen");
        let path = scratch.lock_path();
        write_fixture(&path, 4_321, "the-reclaimer", 50);

        // A guard whose lock was reclaimed while it was stalled: same path,
        // different owner on disk. Constructed directly because the reclaim it
        // simulates cannot happen in-process on Windows, where the guard's own
        // handle blocks it.
        let stalled = LockGuard {
            path: path.clone(),
            owner: LockOwner { pid: std::process::id(), started_ms: 0, label: "stalled".into() },
            file: None,
            release_attempted: false,
        };
        let error = stalled.release().expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::LockBroken);
        assert!(error.detail.contains("4321"), "detail: {}", error.detail);
        assert!(path.exists(), "the reclaimer's lock must survive");
        assert_eq!(read_owner(&path).expect("read").expect("owner").pid, 4_321);
    }

    #[test]
    fn heartbeat_on_a_released_guard_reports_broken_instead_of_recreating_the_file() {
        let scratch = Scratch::new("deadguard");
        let path = scratch.lock_path();
        let released = LockGuard {
            path: path.clone(),
            owner: LockOwner { pid: 1, started_ms: 0, label: "gone".into() },
            file: None,
            release_attempted: false,
        };
        let error = released.heartbeat(10).expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::LockBroken);
        assert!(!path.exists(), "a dead guard must not resurrect its lock file");
    }

    #[cfg(not(windows))]
    #[test]
    fn a_lock_created_but_never_written_is_reclaimed_by_age() {
        // Crash simulation: the directory entry is journalled before the data,
        // so a power cut between `create_new` and the first record write leaves
        // exactly this — a zero byte lock file with no owner in it.
        let scratch = Scratch::new("torncreate");
        let path = scratch.lock_path();
        File::create(&path).expect("simulate the crashed create");

        // Nobody is recorded, so nobody can be named.
        assert_eq!(read_owner(&path).expect("read owner"), None);

        // Younger than the stale window: still refuses, because a holder one
        // instruction away from writing its record is indistinguishable.
        let fresh = acquire(&path, "waiter", wall_now_ms(), &limits_waiting(60))
            .expect_err("must not steal a fresh incomplete lock");
        assert_eq!(fresh.code, FsErrorCode::LockBusy);
        assert!(path.exists());

        // Older than the stale window: reclaimed, so a crash cannot fence the
        // root off forever.
        let guard = acquire(&path, "recovered", wall_now_ms() + 60_000, &FsLimits::TINY)
            .expect("stale incomplete lock must be reclaimable");
        assert_eq!(guard.owner().label, "recovered");
        assert_eq!(read_owner(&path).expect("read").expect("owner").pid, std::process::id());
    }

    #[cfg(windows)]
    #[test]
    fn windows_reclaims_a_crashed_foreign_lock_without_waiting_out_its_heartbeat() {
        // A live Windows holder denies FILE_SHARE_DELETE, so the rename is the
        // liveness proof. This fixture has no live handle: it is the exact
        // residue left after the kernel closes a killed process's handles.
        let scratch = Scratch::new("win-immediate-crash-reclaim");
        let path = scratch.lock_path();
        let now = wall_now_ms();
        write_fixture(&path, u32::MAX - 1, "crashed-holder", now);

        let guard = acquire(&path, "recovery", now + 1, &limits_waiting(60))
            .expect("a dead holder's renameable lock must be reclaimed immediately");
        assert_eq!(guard.owner().label, "recovery");
        guard.release().expect("release recovery lock");

        // The narrower crash between create_new and record publication has no
        // pid at all, but the same OS proof applies: a live codevalanche still has
        // the no-delete-share handle, a dead one does not.
        File::create(&path).expect("simulate create-before-record crash");
        let guard = acquire(&path, "recordless-recovery", now + 2, &limits_waiting(60))
            .expect("a renameable recordless lock must be reclaimed immediately");
        guard.release().expect("release recordless recovery lock");
    }

    #[test]
    fn a_heartbeat_in_the_future_never_justifies_a_reclaim() {
        let scratch = Scratch::new("skew");
        let path = scratch.lock_path();
        write_fixture(&path, 0, "clock-skewed", 9_000_000);

        let error = acquire(&path, "thief", 1_000, &limits_waiting(60))
            .expect_err("negative age must not be treated as stale");
        assert_eq!(error.code, FsErrorCode::LockBusy);
    }

    #[test]
    fn reclaim_puts_back_a_lock_it_did_not_judge() {
        let scratch = Scratch::new("stomp");
        let path = scratch.lock_path();
        write_fixture(&path, 7, "fresh-holder", 1_000);

        // The bytes a reclaimer judged stale a moment ago no longer describe
        // what is on disk, so the rename must be undone.
        assert!(!reclaim(
            &path,
            b"{\"pid\":9,\"startedMs\":0,\"label\":\"old\",\"heartbeatMs\":0}\n"
        ));
        assert!(path.exists(), "the fresh lock must be put back");
        assert_eq!(read_owner(&path).expect("read").expect("owner").pid, 7);
        assert!(!stale_sibling(&path).exists());
    }

    #[test]
    fn liveness_is_conservative_and_knows_its_two_certainties() {
        assert!(is_process_alive(std::process::id()));
        assert_eq!(liveness(std::process::id()), Liveness::Alive);
        assert!(!is_process_alive(0), "pid 0 can never be a Codevalanche holder");
        assert_eq!(liveness(0), Liveness::Dead);

        // Whatever the platform answers for a stranger, it may never be a
        // confident "dead" unless it can actually prove it.
        let stranger = liveness(u32::MAX - 1);
        if cfg!(target_os = "linux") {
            assert_eq!(stranger, Liveness::Dead, "/proc can prove this one");
        } else {
            assert_eq!(stranger, Liveness::Unknown, "no std-only proof exists here");
            assert!(is_process_alive(u32::MAX - 1), "unknown must read as alive");
        }
    }

    #[test]
    fn exactly_one_of_eight_racing_threads_takes_the_lock() {
        let scratch = Scratch::new("race");
        let path = scratch.lock_path();
        let barrier = Arc::new(Barrier::new(8));
        let winners = Arc::new(AtomicUsize::new(0));

        let handles: Vec<_> = (0..8)
            .map(|index| {
                let path = path.clone();
                let barrier = Arc::clone(&barrier);
                let winners = Arc::clone(&winners);
                thread::spawn(move || {
                    barrier.wait();
                    let guard = try_acquire(&path, &format!("thread-{index}"), 0)
                        .expect("try_acquire must not error");
                    if guard.is_some() {
                        winners.fetch_add(1, Ordering::SeqCst);
                    }
                    // Hold every winner's guard until all threads have tried,
                    // so a fast release cannot manufacture a second winner.
                    barrier.wait();
                    drop(guard);
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("thread");
        }

        assert_eq!(winners.load(Ordering::SeqCst), 1, "the lock admitted more than one holder");
        assert!(!path.exists(), "the winner must have released");
    }

    #[test]
    fn waiting_acquirers_are_serialised_never_overlapped() {
        let scratch = Scratch::new("mutex");
        let path = scratch.lock_path();
        let inside = Arc::new(AtomicUsize::new(0));
        let overlaps = Arc::new(AtomicUsize::new(0));
        let limits = limits_waiting(10_000);

        let handles: Vec<_> = (0..4)
            .map(|index| {
                let path = path.clone();
                let inside = Arc::clone(&inside);
                let overlaps = Arc::clone(&overlaps);
                thread::spawn(move || {
                    for round in 0..3 {
                        let guard = acquire(&path, &format!("t{index}-r{round}"), 0, &limits)
                            .expect("acquire within budget");
                        if inside.fetch_add(1, Ordering::SeqCst) != 0 {
                            overlaps.fetch_add(1, Ordering::SeqCst);
                        }
                        thread::sleep(Duration::from_millis(2));
                        inside.fetch_sub(1, Ordering::SeqCst);
                        guard.release().expect("release");
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("thread");
        }

        assert_eq!(overlaps.load(Ordering::SeqCst), 0, "two holders were inside at once");
        assert!(!path.exists());
    }

    #[test]
    fn directory_lock_matches_the_proper_lockfile_shape_and_refreshes_heartbeat() {
        let scratch = Scratch::new("directory-roundtrip");
        let path = scratch.dir.join("shared.lock");

        let mut guard =
            try_acquire_directory(&path, 1_000_000, 30_000).expect("acquire").expect("winner");
        assert!(path.is_dir(), "the compatibility lock must be a directory");
        let entries = fs::read_dir(&path).expect("read lock directory").count();
        assert_eq!(entries, usize::from(cfg!(windows)), "unexpected compatibility lock contents");
        assert!(
            try_acquire_directory(&path, 1_001_000, 30_000).expect("busy probe").is_none(),
            "a second holder entered the same directory lock",
        );

        let before = path.metadata().expect("metadata before heartbeat").modified().expect("mtime");
        guard.heartbeat(1_010_000).expect("heartbeat");
        let after = path.metadata().expect("metadata after heartbeat").modified().expect("mtime");
        assert!(after > before, "heartbeat did not refresh the directory mtime");

        guard.release().expect("release");
        assert!(!path.exists(), "release must remove the empty compatibility directory");
    }

    #[test]
    fn directory_lock_reclaims_only_an_unchanged_stale_empty_directory() {
        let scratch = Scratch::new("directory-stale");
        let path = scratch.dir.join("shared.lock");
        fs::create_dir(&path).expect("create stale lock");
        set_directory_modified_ms(&path, 1_000).expect("age stale lock");

        let guard =
            try_acquire_directory(&path, 40_000, 30_000).expect("reclaim").expect("reclaimer");
        let entries = fs::read_dir(&path).expect("read new lock").count();
        assert_eq!(entries, usize::from(cfg!(windows)));
        guard.release().expect("release reclaimer");

        fs::create_dir(&path).expect("create nonempty stale lock");
        fs::write(path.join("foreign-owner"), b"do not erase").expect("write owner evidence");
        set_directory_modified_ms(&path, 1_000).expect("age nonempty lock");
        let error = try_acquire_directory(&path, 40_000, 30_000)
            .expect_err("nonempty lock must fail closed");
        assert_eq!(error.code, FsErrorCode::LockBroken);
        assert!(path.join("foreign-owner").exists(), "foreign evidence was deleted");
    }

    #[path = "../../lock_directory_tests.rs"]
    mod directory_tests;
}

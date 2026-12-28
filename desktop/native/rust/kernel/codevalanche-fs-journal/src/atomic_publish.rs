//! Publication paths for the same staged atomic writer.

use super::*;

type RecordStream<'a, Error> = Box<dyn FnOnce(&mut dyn std::io::Write) -> Result<(), Error> + 'a>;

/// Payload already in memory or written through a buffered staging stream.
pub enum AtomicPayload<'a, Error> {
    Bytes(&'a [u8]),
    Stream(RecordStream<'a, Error>),
}

impl<'a, Error, T: AsRef<[u8]> + ?Sized> From<&'a T> for AtomicPayload<'a, Error> {
    fn from(bytes: &'a T) -> Self {
        Self::Bytes(bytes.as_ref())
    }
}

impl AtomicWrite {
    /// Fill a stage under the caller's byte and permission policy before publication.
    pub fn fill<E>(
        &mut self,
        payload: AtomicPayload<'_, E>,
        write_error: impl FnOnce(FsError) -> E,
        flush_error: impl FnOnce(std::io::Error) -> E,
    ) -> Result<(), E> {
        match payload {
            AtomicPayload::Bytes(bytes) => self.write_all(bytes).map_err(write_error),
            AtomicPayload::Stream(write) => {
                let mut buffer = std::io::BufWriter::with_capacity(1 << 20, &mut *self);
                let result = write(&mut buffer).and_then(|()| buffer.flush().map_err(flush_error));
                // Never let Drop retry a failed write or drain an unfinished record.
                let _ = buffer.into_parts();
                if result.is_err() {
                    self.failed = true;
                }
                result
            }
        }
    }
    /// Publish only where nothing holds the name: whoever saved there since the replay removed it
    /// keeps that file. The stage needs a retained parent.
    pub(crate) fn commit_new(mut self, filesystem: &crate::capability::WorkspaceFs) -> FsResult<()> {
        self.finish(|writer| {
            let parent = writer.authority.as_ref()
                .ok_or_else(|| FsError::transaction_state("replay needs a retained directory"))?;
            publish_new(filesystem, parent, &writer.temp, &writer.target).map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    FsError::stale_baseline(&writer.target, "file appeared during restore")
                } else {
                    crate::capability::io_error(error, &writer.target)
                }
            })
        })
    }

    /// Open a staging file for an application-owned record that refuses a read-only target.
    pub fn begin_writable(target: &Path, options: &AtomicWriteOptions, limits: &FsLimits) -> FsResult<Self> {
        refuse_read_only(target)?;
        Self::begin(target, options, limits)
    }

    /// Open a staging file through a retained directory beneath an authorized root.
    pub fn begin_under(root: &Path, target: &Path, options: &AtomicWriteOptions, limits: &FsLimits) -> FsResult<Self> {
        let diagnostic = if target.is_absolute() { target.to_path_buf() } else { root.join(target) };
        if !root.is_absolute() || !diagnostic.starts_with(root) || diagnostic == root {
            return Err(FsError::path_escape(&diagnostic, "atomic target must be below its authorized root"));
        }
        let workspace = crate::capability::WorkspaceFs::open_resolved(root)?;
        let (parent, name) = workspace.parent(&diagnostic, options.create_parents)?;
        Self::begin_at(&parent, &name, &diagnostic, options, limits)
    }

    /// Publish a record without clearing read-only protection.
    pub fn commit_writable(mut self) -> FsResult<()> {
        self.finish(|writer| {
            if let Some(parent) = &writer.authority {
                writer.publish_in_scope(&mut || {
                    if parent.symlink_metadata(writer.target.file_name().unwrap())
                        .is_ok_and(|metadata| metadata.permissions().readonly())
                    {
                        return Err(read_only_target(&writer.target));
                    }
                    Ok(())
                })
            } else {
                replace_writable_from(&writer.temp, &writer.target)
            }
        })
    }

    /// Publish from an application-owned private staging directory into its parent.
    pub fn commit_into_parent(mut self, target: &Path) -> FsResult<()> {
        let parent = parent_dir(target)?;
        if self.authority.is_some() || self.parent.parent() != Some(parent.as_path())
            || self.target.file_name() != target.file_name()
        {
            return Err(FsError::invalid_path(target, "private stage and target must have the same name in adjacent directories"));
        }
        // The private staging directory protects the ACL. On Windows the
        // destination's DOS attributes live in Permissions independently
        // of that ACL. On Unix retain the stage's private 0600 mode.
        #[cfg(windows)]
        match fs::symlink_metadata(target) {
            Ok(meta) if !meta.is_file() => {
                return Err(FsError::new(FsErrorCode::WrongKind, "private destination is not a file").with_path(target));
            }
            Ok(meta) if meta.permissions().readonly() => return Err(read_only_target(target)),
            Ok(meta) => self.set_permissions(meta.permissions())?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(FsError::from_io(&error, Some(target), "inspect private destination")),
        }
        self.target = target.to_path_buf();
        self.parent = parent;
        self.commit_writable()
    }

    /// Publish through the retained parent, checking the caller's authority before every attempt.
    /// On failure return the stage so the caller can recheck authority before cleanup.
    pub fn commit_in_scope(mut self, mut guard: impl FnMut() -> FsResult<()>) -> Result<(), (FsError, Self)> {
        match self.finish(|writer| writer.publish_in_scope(&mut guard)) {
            Ok(()) => Ok(()),
            Err(error) => Err((error, self)),
        }
    }

    fn publish_in_scope(&self, guard: &mut impl FnMut() -> FsResult<()>) -> FsResult<()> {
        let parent = self.authority.as_ref().ok_or_else(|| FsError::transaction_state("scoped publish requires a retained parent"))?;
        let temp = self.temp.file_name().unwrap();
        let target = self.target.file_name().unwrap();
        retry_retained_rename(
            &self.target,
            std::time::Duration::from_secs(1),
            guard,
            || parent.rename(temp, parent, target),
        )
    }

    /// Publish an application record used by the Windows Node sidecar. The
    /// supplied suffix keeps interrupted stages visible to the profile sweeper.
    #[cfg(windows)]
    pub fn publish_application_record(
        target: &Path,
        bytes: &[u8],
        budget: std::time::Duration,
        use_private_stage: bool,
        nonce: &str,
    ) -> FsResult<()> {
        use cap_fs_ext::DirExt;

        let anchor = target
            .ancestors()
            .last()
            .filter(|ancestor| ancestor.is_absolute())
            .ok_or_else(|| FsError::invalid_path(target, "application target must be absolute"))?;
        let parent_path = parent_dir(target)?;
        crate::SafeRelPath::parse(target.strip_prefix(anchor).map_err(|_| {
            FsError::invalid_path(target, "application target has no filesystem anchor")
        })?)?;
        let workspace = crate::capability::WorkspaceFs::open_resolved(anchor)?;
        let (destination, leaf) = workspace.parent(target, true)?;
        let leaf_text = leaf
            .to_str()
            .ok_or_else(|| FsError::invalid_path(target, "application target name is not Unicode"))?;
        let temporary = application_stage_name(leaf_text, nonce)?;
        let options = AtomicWriteOptions {
            preserve_permissions: false,
            ..AtomicWriteOptions::durable()
        };
        let limits = FsLimits {
            max_file_bytes: u64::MAX,
            ..FsLimits::DEFAULT
        };
        verify_application_target(&destination, &leaf, target)?;

        let mut cross_device = false;
        if use_private_stage {
            if let Ok(private) = destination.open_dir_nofollow(".tmp-private") {
                let diagnostic = parent_path.join(".tmp-private").join(&leaf);
                let outcome = Self::begin_at_named(&private, &leaf, &diagnostic, &options, &limits, &temporary)
                    .and_then(|writer| {
                        writer.publish_application_stage(bytes, &destination, &leaf, target, budget, &mut cross_device)
                    });
                match outcome {
                    Err(error) if cross_device || error.code == FsErrorCode::NotFound => {},
                    outcome => return outcome,
                }
            }
        }

        Self::begin_at_named(&destination, &leaf, target, &options, &limits, &temporary)?
            .publish_application_stage(bytes, &destination, &leaf, target, budget, &mut cross_device)
    }

    #[cfg(windows)]
    fn publish_application_stage(
        mut self,
        bytes: &[u8],
        destination: &cap_std::fs::Dir,
        leaf: &std::ffi::OsStr,
        target: &Path,
        budget: std::time::Duration,
        cross_device: &mut bool,
    ) -> FsResult<()> {
        self.write_all(bytes)?;
        let destination_parent = parent_dir(target)?;
        let cross_directory = self.parent != destination_parent;
        self.target = target.to_path_buf();
        let mut published = false;
        let rename_error = std::cell::Cell::new(None);
        let outcome = self.finish(|writer| {
            let source = writer.authority.as_ref().ok_or_else(|| FsError::transaction_state("application publish requires a retained parent"))?;
            retry_retained_rename(
                target,
                budget,
                || {
                    rename_error.set(None);
                    verify_application_target(destination, leaf, target)
                },
                || {
                    let result = source.rename(writer.temp.file_name().unwrap(), destination, leaf);
                    rename_error.set(result.as_ref().err().and_then(|error| error.raw_os_error()));
                    published = result.is_ok();
                    result
                },
            )
        });
        if published {
            if cross_directory {
                let _ = crate::capability::sync_dir(destination, &destination_parent);
            }
            // Node treats a directory sync after successful publication as best effort.
            return Ok(());
        }
        let rename_error = rename_error.get();
        *cross_device = rename_error == Some(17);
        outcome.map_err(|mut error| {
            if matches!(rename_error, Some(32 | 33)) {
                error.code = FsErrorCode::LockBusy;
            }
            error
        })
    }

    /// Release the handle and leave the stage for a later verified sweep.
    pub fn leave_staged(mut self) {
        self.armed = false;
    }
}

fn retry_retained_rename(
    target: &Path,
    budget: std::time::Duration,
    mut guard: impl FnMut() -> FsResult<()>,
    mut rename: impl FnMut() -> std::io::Result<()>,
) -> FsResult<()> {
    let started = std::time::Instant::now();
    let mut backoff = std::time::Duration::from_millis(10);
    loop {
        guard()?;
        match rename() {
            Ok(()) => return Ok(()),
            Err(error) if codevalanche_fs_journal_platform::replace_contended(&error) && started.elapsed() < budget => {
                std::thread::sleep(backoff.min(budget.saturating_sub(started.elapsed())));
                backoff = (backoff * 2).min(std::time::Duration::from_millis(160));
            }
            Err(error) => return Err(crate::capability::io_error(error, target)),
        }
    }
}

#[cfg(windows)]
fn application_stage_name(leaf: &str, nonce: &str) -> FsResult<String> {
    let mut groups = nonce.split('-');
    let valid = [8, 4, 4, 4, 12].into_iter().all(|length| {
        groups.next().is_some_and(|part| {
            part.len() == length && part.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    });
    if !valid || groups.next().is_some() {
        return Err(FsError::invalid_path(Path::new(leaf), "application stage nonce is invalid"));
    }
    Ok(format!("{leaf}.tmp.{}.{nonce}", std::process::id()))
}

#[cfg(windows)]
fn verify_application_target(directory: &cap_std::fs::Dir, leaf: &std::ffi::OsStr, target: &Path) -> FsResult<()> {
    let meta = match directory.symlink_metadata(leaf) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(crate::capability::io_error(error, target)),
    };
    if crate::capability::is_link(&meta) {
        return Err(FsError::new(FsErrorCode::UnexpectedLink, "application target is a link").with_path(target));
    }
    if !meta.is_file() {
        return Err(FsError::new(FsErrorCode::WrongKind, "application target is not a file").with_path(target));
    }
    if meta.permissions().readonly() {
        return Err(read_only_target(target));
    }
    Ok(())
}

/// One-shot atomic replacement for a payload already in memory.
///
/// This is the call almost everything should use. The streaming
/// [`AtomicWrite`] is for the case where holding the payload in memory is
/// itself the problem.
pub fn write_atomic(
    target: &Path,
    bytes: &[u8],
    options: &AtomicWriteOptions,
    limits: &FsLimits,
) -> FsResult<FileMeta> {
    let mut writer = AtomicWrite::begin(target, options, limits)?;
    // A failure here drops the stage before it can replace the target.
    writer.fill(AtomicPayload::Bytes(bytes), |error| error, |error| {
        FsError::from_io(&error, Some(target), "could not flush staged content")
    })?;
    writer.commit()
}

/// Ș1 (28 nov): the single door for a whole file already in memory, for the
/// crates that used to carry their own temp-and-rename. Durable (content and
/// directory reach the disk before the call returns), missing parents created,
/// a staging name unique per write so two writers of one file never share it.
pub fn replace_file(target: &Path, bytes: &[u8]) -> FsResult<()> {
    let options = AtomicWriteOptions { create_parents: true, ..AtomicWriteOptions::durable() };
    replace_writable_file(target, bytes, &options, &FsLimits::default())
}

/// The same writable replacement with the caller's parent, permission and size policy.
pub fn replace_writable_file(
    target: &Path,
    bytes: &[u8],
    options: &AtomicWriteOptions,
    limits: &FsLimits,
) -> FsResult<()> {
    replace_writable_file_with(target, bytes, options, limits, |_| Ok(()))
}

/// Prepare a still-empty staging file, then write its payload and publish it.
pub fn replace_writable_file_with(
    target: &Path,
    bytes: &[u8],
    options: &AtomicWriteOptions,
    limits: &FsLimits,
    prepare_stage: impl FnOnce(&Path) -> std::io::Result<()>,
) -> FsResult<()> {
    stage_writable_file_with(target, bytes, options, limits, prepare_stage)?.commit_writable()
}

/// Fill a prepared stage and leave its publication to the caller.
pub fn stage_writable_file_with(
    stage_target: &Path,
    bytes: &[u8],
    options: &AtomicWriteOptions,
    limits: &FsLimits,
    prepare_stage: impl FnOnce(&Path) -> std::io::Result<()>,
) -> FsResult<AtomicWrite> {
    let mut writer = AtomicWrite::begin_writable(stage_target, options, limits)?;
    prepare_stage(writer.temp_path()).map_err(|error| {
        FsError::from_io(&error, Some(writer.temp_path()), "could not prepare staged file")
    })?;
    writer.write_all(bytes)?;
    Ok(writer)
}

/// `replace_atomic_from` for a caller whose read-only target means "do not
/// touch": it refuses with `PermissionDenied` instead of clearing the flag
/// (safe reset's protection record, a file the person locked on purpose).
pub fn replace_writable_from(temp: &Path, target: &Path) -> FsResult<()> {
    refuse_read_only(target)?;
    os_rename(temp, target).map_err(|error| FsError::from_io(&error, Some(target), "could not rename staged file onto writable target"))
}

/// The single-door callers (`replace_file`, `replace_private_file`,
/// `replace_writable_from`) keep what their own replace did before: a
/// read-only target is refused, never unlocked behind the person's back.
fn refuse_read_only(target: &Path) -> FsResult<()> {
    if fs::metadata(target).is_ok_and(|m| m.permissions().readonly()) {
        return Err(read_only_target(target));
    }
    Ok(())
}

fn read_only_target(target: &Path) -> FsError {
    let error = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
    FsError::from_io(&error, Some(target), "target is read-only and is not replaced")
}

/// `replace_file` for a secret (a private key, a credential): on Unix the
/// staging file is made 0600 before a single byte is written and the
/// replacement keeps 0600. On Windows the per-user profile's default ACLs
/// already exclude other users, as the crates that carried this did.
pub fn replace_private_file(target: &Path, bytes: &[u8]) -> FsResult<()> {
    let options = AtomicWriteOptions { create_parents: true, preserve_permissions: false, ..AtomicWriteOptions::durable() };
    let mut writer = AtomicWrite::begin_writable(target, &options, &FsLimits::default())?;
    writer.set_private_mode()?;
    writer.write_all(bytes)?;
    writer.commit_writable()
}

/// Ș1 (28 nov): on Windows the rename is written through (`MoveFileExW`
/// with WRITE_THROUGH, through `codevalanche-process-birth`, since this crate
/// forbids `unsafe`), as the crates that had their own replace already did.
///
/// Two writers replacing the same record at once on Windows get a brief
/// access-denied or sharing violation while the other's replace holds the
/// target. That is waited out within `RENAME_BUSY_BUDGET`, never refused at
/// once; a read-only target is not busy and returns at once to the caller's
/// read-only handling.
fn os_rename(temp: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use codevalanche_fs_journal_platform::publish_path;
        let source = publish_path(temp)?;
        let destination = publish_path(target)?;
        // Concurrent MoveFileExW calls for the same destination can starve
        // one another until the retry budget expires. Serialize just the
        // syscall, never staging, flushing, or sleep. The fixed table keeps
        // no user paths and bounds memory even for a large workspace.
        use std::hash::{DefaultHasher, Hash, Hasher};
        use std::sync::Mutex;
        static RENAMES: [Mutex<()>; 128] = [const { Mutex::new(()) }; 128];
        let mut hash = DefaultHasher::new();
        destination.hash(&mut hash);
        let gate = &RENAMES[hash.finish() as usize % RENAMES.len()];
        let started = std::time::Instant::now();
        let mut pause = std::time::Duration::from_millis(1);
        loop {
            let result = {
                let _guard = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                codevalanche_process_birth::replace_write_through(&source, &destination)
            };
            match result {
                Err(error) if rename_busy(&error, target) && started.elapsed() < RENAME_BUSY_BUDGET => {
                    std::thread::sleep(pause);
                    crate::io_scope::operation("rename_retry");
                    pause = (pause * 2).min(std::time::Duration::from_millis(50));
                }
                other => return other,
            }
        }
    }
    #[cfg(not(windows))]
    return fs::rename(temp, target);
}

#[cfg(windows)]
fn publish_new(filesystem: &crate::capability::WorkspaceFs, _: &cap_std::fs::Dir, temp: &Path, target: &Path) -> std::io::Result<()> {
    // The move goes by path: every folder above it stays the one that was checked.
    let _pins = filesystem.pin_replay_parent(target).map_err(std::io::Error::other)?;
    super::AtomicWrite::wait_out_busy(|| {
        let moved = move_entry_no_replace(temp, target);
        // A name that is taken is an answer, whatever error the disk gave.
        match moved {
            Err(_) if fs::symlink_metadata(target).is_ok() => Err(std::io::ErrorKind::AlreadyExists.into()),
            other => other,
        }
    })
}

#[cfg(not(windows))]
fn publish_new(_: &crate::capability::WorkspaceFs, parent: &cap_std::fs::Dir, temp: &Path, target: &Path) -> std::io::Result<()> {
    use std::io::ErrorKind;
    let (Some(stage), Some(leaf)) = (temp.file_name(), target.file_name()) else {
        return Err(ErrorKind::InvalidInput.into());
    };
    #[cfg(target_os = "linux")]
    match rustix::fs::renameat_with(parent, stage, parent, leaf, rustix::fs::RenameFlags::NOREPLACE) {
        Ok(()) => return Ok(()),
        Err(rustix::io::Errno::EXIST) => return Err(ErrorKind::AlreadyExists.into()),
        // Not every disk has it.
        Err(_) => {}
    }
    match parent.hard_link(stage, parent, leaf) {
        Ok(()) => return parent.remove_file(stage),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => return Err(error),
        Err(_) => {}
    }
    // A disk with neither: look, then rename. Refusing here would leave the file missing.
    match parent.symlink_metadata(leaf) {
        Ok(_) => Err(ErrorKind::AlreadyExists.into()),
        Err(error) if error.kind() == ErrorKind::NotFound => parent.rename(stage, parent, leaf),
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
impl super::AtomicWrite {
    /// Repeats `act` while another program holds the file for a moment, as `os_rename` does.
    pub(crate) fn wait_out_busy<T>(mut act: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
        let started = std::time::Instant::now();
        let mut pause = std::time::Duration::from_millis(1);
        loop {
            match act() {
                // 5 = access denied, 32 = sharing violation.
                Err(error) if matches!(error.raw_os_error(), Some(5) | Some(32)) && started.elapsed() < RENAME_BUSY_BUDGET => {
                    std::thread::sleep(pause);
                    pause = (pause * 2).min(std::time::Duration::from_millis(50));
                }
                other => return other,
            }
        }
    }
}

/// How long a replace waits out another writer holding the same target.
#[cfg(windows)]
const RENAME_BUSY_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(windows)]
fn rename_busy(error: &std::io::Error, target: &Path) -> bool {
    // 5 = access denied, 32 = sharing violation.
    matches!(error.raw_os_error(), Some(5) | Some(32))
        && !fs::metadata(target).map(|m| m.permissions().readonly()).unwrap_or(false)
}

/// Renames `temp` onto `target`, defeating the two ways a platform refuses.
///
/// Exposed separately because recovery and the transaction executor also need
/// to publish a file that was staged earlier, possibly by a process that has
/// since died.
///
/// **Windows read-only targets.** `MoveFileEx` with `REPLACE_EXISTING` fails
/// with access-denied when the destination carries the read-only attribute. A
/// read-only file must still be replaceable — otherwise a transaction that
/// legitimately rewrites a protected file cannot complete, and the caller's only
/// alternative is a truncating write, which is worse in every way. So the flag
/// is cleared and the rename retried. If the retry still fails the flag is put
/// back, so a refusal never leaves the user's file less protected than it was.
///
/// A filesystem that cannot replace atomically must refuse. Unlinking the old
/// name first would lose a complete document if the second rename failed.
pub fn replace_atomic_from(temp: &Path, target: &Path) -> FsResult<()> {
    os_rename(temp, target).or_else(|first| handle_replace_failure(temp, target, first))
}

pub(super) fn handle_replace_failure(temp: &Path, target: &Path, first: std::io::Error) -> FsResult<()> {

    if first.kind() == std::io::ErrorKind::PermissionDenied {
        let existing = FileMeta::read(target)?;
        if existing.kind == FileKind::File && existing.read_only {
            clear_read_only(target)?;
            match os_rename(temp, target) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    let _ = set_read_only(target);
                    return Err(FsError::from_io(
                        &error,
                        Some(target),
                        "could not replace target after clearing its read-only flag",
                    ));
                }
            }
        }
    }

    Err(FsError::from_io(&first, Some(target), "could not rename staged file onto target"))
}

/// P12 (execution 36): the single door for a lock file. It holds no data (nothing reads its
/// bytes), so it is opened for writing, created when missing and never truncated; the caller locks
/// the returned handle. Living here keeps every write-capable open in the canonical writers, so the
/// direct-writes gate can name any other one as new.
pub fn open_lock_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)
}

/// Open a stable lock beside a replaceable document through its retained
/// parent. Never truncate data or follow a redirected lock name.
pub fn open_lock_under(root: &Path, path: &Path) -> FsResult<File> {
    use cap_fs_ext::{FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
    let workspace = crate::capability::WorkspaceFs::open_resolved(root)?;
    let (parent, name) = workspace.parent(path, false)?;
    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true).write(true).create(true).follow(FollowSymlinks::No);
    let file = parent.open_with(name, &options)
        .map_err(|error| crate::capability::io_error(error, path))?;
    let metadata = file.metadata().map_err(|error| crate::capability::io_error(error, path))?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(FsError::new(FsErrorCode::LockBroken, "invalid document lock").with_path(path));
    }
    Ok(file.into_std())
}

/// P12 (execution 36): the single door for moving a whole file or folder that already exists,
/// within one volume, in one directory operation. No bytes are written, so nothing can tear; the
/// move either happened or did not.
pub fn move_entry(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::rename(from, to)
}

/// P12 (execution 36): append-only log or ledger. Created when missing, every write lands at the
/// end. The caller syncs what must be durable; a crash can leave at most a torn last record, which
/// readers of such files skip or repair.
pub fn open_append(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

/// P12 (execution 36): a file that must not exist yet (a claim, a marker, an owner record),
/// created exclusively, written and synced. `AlreadyExists` when another writer got there first.
pub fn create_new_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    if written.is_err() {
        drop(file);
        let _ = fs::remove_file(path);
    }
    written
}

/// P12 (execution 36): an exclusively created handle the caller fills and publishes itself
/// (a staging file it renames with [`move_entry`] or links with [`link_new`]).
pub fn create_new_handle(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).write(true).create_new(true).open(path)
}

/// P12 (execution 36): publishes `from` under `to` only when `to` does not exist (a hard link
/// never replaces): exactly one claimant wins.
pub fn link_new(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::hard_link(from, to)
}

/// P12 (execution 36): a copy published whole and durably: `to` is the old file or the full
/// copy, never a part.
pub fn copy_file_atomic(from: &Path, to: &Path) -> FsResult<()> {
    let options = AtomicWriteOptions { create_parents: true, ..AtomicWriteOptions::durable() };
    copy_staged(from, to, &options, &FsLimits::DEFAULT)?.commit_writable()
}
/// P12 (execution 36): output nobody reads back as a durable record (a log a child process
/// writes, a scratch or cache file, a download staged before its verified publication):
/// created or truncated. Records never use this.
pub fn open_scratch_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().write(true).create(true).truncate(true).open(path)
}

/// P12 (execution 36): [`open_scratch_file`] for bytes already in memory.
pub fn write_scratch_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    fs::write(path, bytes)
}

/// P12 (execution 36): opens an existing file for in-place writes (a sparse preallocation, a
/// ledger the caller repairs under its own lock). The caller owns the durability argument.
pub fn open_existing_for_write(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).write(true).open(path)
}

/// P12 (execution 36): a write-capable open whose flags the caller must set itself (a Windows
/// share mode, a Unix `custom_flags`/`mode`, a combination no other door has). Nothing is
/// published by this door: the caller owns what it writes and how it becomes durable. Prefer a
/// named door whenever one fits; this one only keeps the open inside the canonical writers.
pub fn open_with_options(path: &Path, configure: impl FnOnce(&mut OpenOptions)) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    configure(&mut options);
    options.open(path)
}

/// P12 (execution 36): [`create_new_handle`] with a Unix permission mode (`0o600` for a secret,
/// `0o700` for an executable) applied at creation, so the file never exists more open than that.
/// The mode is ignored on Windows, where the file inherits its folder's ACL as before.
pub fn create_new_with_mode(path: &Path, mode: u32) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    #[cfg(not(unix))]
    let _ = mode;
    options.open(path)
}

/// P12 (execution 36): [`create_new_with_mode`] for a private file (`0o600`).
pub fn create_new_private_handle(path: &Path) -> std::io::Result<File> {
    create_new_with_mode(path, 0o600)
}

/// P12 (execution 36): appends to a log that must already exist (`NotFound` otherwise); the
/// caller syncs what must be durable.
pub fn open_append_existing(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().append(true).open(path)
}

/// P12 (execution 36): a durable whole copy for files too large to hold in memory: streamed to an
/// exclusive sibling, synced, then renamed over `to`. `to` is the old file or the full copy.
pub fn copy_file_streaming(from: &Path, to: &Path) -> FsResult<u64> {
    let limits = FsLimits { max_file_bytes: u64::MAX, ..FsLimits::DEFAULT };
    let staged = copy_staged(from, to, &AtomicWriteOptions::durable(), &limits)?;
    let bytes = staged.written();
    staged.commit()?;
    Ok(bytes)
}

fn copy_staged(
    from: &Path,
    to: &Path,
    options: &AtomicWriteOptions,
    limits: &FsLimits,
) -> FsResult<AtomicWrite> {
    use std::io::Read;
    let read_error = |error| FsError::from_io(&error, Some(from), "could not read copy source");
    // Keep reading the opened generation if another writer publishes by
    // rename. Deny in-place changes on Windows for the lifetime of this read.
    let file = codevalanche_fs_journal_platform::open_generation(from).map_err(read_error)?;
    let before = file.metadata().map_err(read_error)?;
    let length = before.len();
    let mut source = file.take(length);
    limits.check_file_bytes(length)?;
    let mut staged = AtomicWrite::begin(to, options, limits)?;
    let mut buffer = vec![0; length.clamp(8192, 128 * 1024) as usize];
    loop {
        match source.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => staged.write_all(&buffer[..n])?,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(read_error(error)),
        }
    }
    let after = source.get_ref().metadata().map_err(read_error)?;
    if staged.written() != length || after.len() != length || before.modified().ok() != after.modified().ok() {
        return Err(FsError::new(FsErrorCode::StaleBaseline, "source changed while copying").with_path(from));
    }
    Ok(staged)
}
/// P12 (execution 36): a plain copy into a staging or scratch file the caller verifies, syncs or
/// publishes itself (never a record's final name).
pub fn copy_to_staging(from: &Path, to: &Path) -> std::io::Result<u64> {
    fs::copy(from, to)
}

/// P12 (execution 36): moves an existing entry over `to`, replacing it, write-through on Windows
/// (and waiting out a concurrent replace of the same target). This is the rename every
/// [`replace_file`] ends with, for callers that staged and synced the file themselves.
pub fn replace_entry(from: &Path, to: &Path) -> std::io::Result<()> {
    os_rename(from, to)
}

/// P12 (execution 36): moves an existing entry to `to` only if `to` does not exist
/// (`AlreadyExists` otherwise, raw error 80/183 on Windows), atomically: a claim or an
/// install that must never overwrite a concurrent winner. Write-through on Windows.
pub fn move_entry_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    codevalanche_process_birth::move_no_replace_write_through(from, to)
}

/// Publishes a staged file under a name nobody holds yet; it never has two names on a disk
/// that can move without replacing. Elsewhere the link refuses a taken name just the same,
/// and the staged name goes at once: a file with two names is refused by its readers.
pub fn publish_staged_no_replace(staged: &Path, to: &Path) -> std::io::Result<()> {
    match move_entry_no_replace(staged, to) {
        Err(error) if matches!(error.kind(), std::io::ErrorKind::InvalidInput | std::io::ErrorKind::Unsupported) => {
            link_new(staged, to)?;
            match fs::remove_file(staged) {
                // A reader that met both names already finished this publication.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                removed => removed,
            }
        }
        moved => moved,
    }
}

/// Publish a document without truncating the user's last complete version.
/// A rename cannot preserve multiple names for one file. Refuse such edits
/// instead of detaching a link or modifying all aliases in place.
pub fn write_workspace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use cap_fs_ext::MetadataExt;
    use std::io::{Error, ErrorKind};

    // Keep the old writer's access check even when the parent grants rename.
    // Never truncate the handle used for the check.
    match OpenOptions::new().write(true).open(path) {
        Ok(file) => {
            let metadata = cap_std::fs::Metadata::from_file(&file)?;
            if !metadata.is_file() || metadata.nlink() != 1 {
                return Err(Error::new(ErrorKind::PermissionDenied, "workspace file is not a single regular file"));
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let limits = FsLimits { max_file_bytes: u64::MAX, ..FsLimits::DEFAULT };
    replace_writable_file(path, bytes, &AtomicWriteOptions::durable(), &limits)
        .map_err(Error::other)
}

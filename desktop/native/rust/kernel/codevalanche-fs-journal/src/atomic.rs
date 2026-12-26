//! Atomic file replacement — the primitive every durable write in this crate
//! stands on.
//!
//! ## The guarantee
//!
//! A reader that opens the target at any instant — while the write is running,
//! at the moment of replacement, straight after a `kill -9`, after the power
//! goes out — sees either the whole previous content or the whole new content.
//! Never a prefix, never a zero-length file, never a missing file. The only
//! construction that delivers that on both platforms Codevalanche ships to is: stage
//! the entire payload in a sibling temp file, force it to stable storage, then
//! rename the temp over the target in a single directory operation.
//!
//! The failure this removes is the one everybody has actually shipped: open the
//! target with `O_TRUNC`, get killed after 40 KB of a 300 KB file, and hand the
//! user a source file that is half old and half new with no record of it.
//!
//! ## Why the temp file is a sibling and never `%TEMP%`
//!
//! `rename` is atomic only *within* a filesystem. Across volumes the OS
//! silently degrades it to copy-then-delete, and a copy is precisely the torn
//! write this module exists to prevent — a crash mid-copy leaves a truncated
//! target. So the staging file is created in the target's own directory,
//! always, and the caller cannot redirect it: `temp_prefix` is a *file-name*
//! prefix and a path separator inside it is refused rather than normalized.
//!
//! ## Why the temp name contains no randomness
//!
//! This crate sits in the integrity path, and integrity code has to be
//! reproducible when it is being blamed. A name built from the process id and a
//! per-process counter means a crash test can predict the exact litter a killed
//! process leaves behind and assert on it; a random suffix means the crash test
//! can only assert "some file matching a glob", which is how a sweeper bug
//! survives its own test suite. Uniqueness across a recycled pid is handled
//! where it actually matters — at creation, with `create_new`, retrying on
//! collision — not by hoping 64 bits of entropy never repeat.

use std::fs::{self, File, OpenOptions, Permissions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::error::{FsError, FsErrorCode, FsResult};
use crate::limits::FsLimits;
use crate::meta::{FileKind, FileMeta};

#[path = "atomic_publish.rs"]
mod publish;
#[path = "atomic_stage.rs"]
mod staging;
use staging::{claim_staging_file, create_staging_file, StagingClaimError};
pub use publish::{
    replace_atomic_from, replace_file, replace_private_file, replace_writable_file,
    replace_writable_file_with, stage_writable_file_with,
    replace_writable_from, write_atomic, AtomicPayload, open_lock_file, open_lock_under, move_entry, open_append,
    create_new_file, create_new_handle, link_new, copy_file_atomic, open_scratch_file,
    write_scratch_file, open_existing_for_write, open_with_options, create_new_with_mode,
    create_new_private_handle, open_append_existing, copy_file_streaming, copy_to_staging,
    replace_entry, move_entry_no_replace, write_workspace_file,
};
#[cfg(windows)]
pub use publish::wait_out_busy;

/// The temp-file prefix the product uses.
///
/// It starts with a dot so an abandoned staging file is hidden on POSIX and
/// sorts away from real content everywhere, and it names the owner so a human
/// who finds one in a repository knows which program to blame.
pub const DEFAULT_TEMP_PREFIX: &str = ".creator-tmp-";

/// How much durability the caller is buying, and what the replacement is
/// allowed to change besides content.
///
/// The two presets exist because the honest answer to "should this `fsync`?"
/// depends on whether losing the write on a power cut is a bug or a shrug.
/// Source files the user will look for tomorrow: yes. A cache the next run
/// rebuilds: no, and paying two disk flushes per file for it is why some tools
/// take a minute to write a thousand files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtomicWriteOptions {
    /// `fsync` the staged content before it becomes visible, and the containing
    /// directory after. Off means the rename is still atomic with respect to
    /// other *processes*, but a power cut can lose it entirely.
    pub sync: bool,
    /// Carry the target's existing permissions onto the replacement, so an edit
    /// is not an accidental `chmod`.
    pub preserve_permissions: bool,
    /// Create missing parent directories instead of refusing with `NotFound`.
    pub create_parents: bool,
    /// File-name prefix for the staging file. Must contain no path separator.
    pub temp_prefix: String,
}

impl AtomicWriteOptions {
    /// The setting for anything the user would notice losing: content is on
    /// stable storage before the name flips.
    ///
    /// Not an associated `const` because the prefix is a `String` and stable
    /// Rust has no way to build one in a const initializer without `unsafe` —
    /// which this crate forbids. The values are the same as a const would carry.
    pub fn durable() -> Self {
        Self {
            sync: true,
            preserve_permissions: true,
            create_parents: false,
            temp_prefix: DEFAULT_TEMP_PREFIX.to_owned(),
        }
    }

    /// Same atomicity, no flushes: for derived files a later run can regenerate.
    ///
    /// A crashed process still never leaves a torn file here — it can only leave
    /// the *old* one. That is the trade, stated plainly.
    pub fn fast() -> Self {
        Self { sync: false, ..Self::durable() }
    }

    /// Rejects a prefix that could move the staging file out of the target's
    /// directory.
    ///
    /// A prefix is user-reachable configuration in a crate whose whole argument
    /// rests on the temp file being a sibling. `../` in it would put the staging
    /// file on another volume and turn the final rename into a copy.
    fn validate_prefix(&self) -> FsResult<()> {
        let prefix = self.temp_prefix.as_str();
        if prefix.is_empty() {
            return Err(FsError::new(
                FsErrorCode::InvalidPath,
                "temp prefix is empty; a staging file needs a distinguishable name",
            ));
        }
        if prefix.len() > 64 {
            return Err(FsError::new(
                FsErrorCode::InvalidPath,
                format!("temp prefix is {} bytes, limit is 64", prefix.len()),
            ));
        }
        if prefix.contains(['/', '\\', ':']) || prefix.contains('\0') {
            return Err(FsError::new(
                FsErrorCode::InvalidPath,
                "temp prefix must be a file-name fragment, not a path",
            ));
        }
        Ok(())
    }
}

impl Default for AtomicWriteOptions {
    fn default() -> Self {
        Self::durable()
    }
}

/// An in-progress replacement: bytes are accumulating in a sibling temp file
/// and the target has not been touched yet.
///
/// The type exists so a caller can stream a payload it never holds in memory
/// and still get the all-or-nothing property. It is deliberately not `Clone` and
/// not `Sync`: two owners of one staging file is two commits racing to rename
/// the same path.
#[derive(Debug)]
pub struct AtomicWrite {
    target: PathBuf,
    parent: PathBuf,
    temp: PathBuf,
    /// `None` once the handle has been surrendered by `commit` or `abort`.
    file: Option<File>,
    written: u64,
    /// An incomplete transfer can leave an unknown prefix on disk. A later
    /// flush or a second call to commit cannot make that prefix publishable.
    failed: bool,
    sync: bool,
    /// Permissions lifted off the target before the write, to be stamped onto
    /// the temp file just before the rename.
    restore: Option<Permissions>,
    limits: FsLimits,
    /// False once the staging file is either renamed away or deleted, so `Drop`
    /// only cleans up the genuinely abandoned case.
    armed: bool,
    authority: Option<cap_std::fs::Dir>,
}

impl AtomicWrite {
    /// Opens a staging file next to `target` and validates everything that can
    /// be known before any bytes exist.
    ///
    /// Refusing here rather than at `commit` matters: a caller that has already
    /// streamed 200 MB into a temp file and only then learns the parent
    /// directory is a regular file has burned the disk write for nothing.
    ///
    /// A `target` that is a directory is [`FsErrorCode::WrongKind`] and a target
    /// that is a symlink is [`FsErrorCode::UnexpectedLink`]: renaming over a
    /// link replaces the *link* with a regular file, silently detaching it from
    /// whatever it pointed at, and that is a data-shape decision the caller has
    /// to make explicitly.
    pub fn begin(target: &Path, options: &AtomicWriteOptions, limits: &FsLimits) -> FsResult<Self> {
        options.validate_prefix()?;
        if target.file_name().is_none() {
            return Err(FsError::invalid_path(target, "target has no file name component"));
        }
        let parent = parent_dir(target)?;
        ensure_parent_directory(&parent, options.create_parents)?;

        let existing = FileMeta::read(target)?;
        match existing.kind {
            FileKind::File | FileKind::Absent => {}
            FileKind::Symlink => {
                return Err(FsError::new(
                    FsErrorCode::UnexpectedLink,
                    "target is a symlink; replacing it would detach the link from its destination",
                )
                .with_path(target))
            }
            other => {
                return Err(FsError::new(
                    FsErrorCode::WrongKind,
                    format!("target is a {}, not a file", other.as_str()),
                )
                .with_path(target))
            }
        }

        let restore = if options.preserve_permissions && existing.kind == FileKind::File {
            Some(read_permissions(target)?)
        } else {
            None
        };

        let mut stage_open = OpenOptions::new();
        stage_open.write(true).create_new(true);
        let (temp, file) = create_staging_file(&parent, &options.temp_prefix, |path| stage_open.open(path))?;
        Ok(Self {
            target: target.to_path_buf(),
            parent,
            temp,
            file: Some(file),
            written: 0,
            failed: false,
            sync: options.sync,
            restore,
            limits: *limits,
            armed: true,
            authority: None,
        })
    }

    /// The same atomic writer, with a retained parent as its I/O authority.
    /// `diagnostic` is never reopened; it only names errors and crash evidence.
    pub(crate) fn begin_at(
        parent: &cap_std::fs::Dir,
        name: &std::ffi::OsStr,
        diagnostic: &Path,
        options: &AtomicWriteOptions,
        limits: &FsLimits,
    ) -> FsResult<Self> {
        Self::begin_at_inner(parent, name, diagnostic, options, limits, None)
    }

    /// Keep a staging name already recognized by an existing profile sweeper.
    pub(crate) fn begin_at_named(
        parent: &cap_std::fs::Dir,
        name: &std::ffi::OsStr,
        diagnostic: &Path,
        options: &AtomicWriteOptions,
        limits: &FsLimits,
        stage_leaf: &str,
    ) -> FsResult<Self> {
        if stage_leaf.contains(['/', '\\', ':', '\0'])
            || stage_leaf.ends_with(['.', ' '])
            || Path::new(stage_leaf).file_name() != Some(std::ffi::OsStr::new(stage_leaf))
            || std::ffi::OsStr::new(stage_leaf) == name
        {
            return Err(FsError::invalid_path(diagnostic, "invalid atomic staging name"));
        }
        Self::begin_at_inner(parent, name, diagnostic, options, limits, Some(stage_leaf))
    }

    fn begin_at_inner(
        parent: &cap_std::fs::Dir,
        name: &std::ffi::OsStr,
        diagnostic: &Path,
        options: &AtomicWriteOptions,
        limits: &FsLimits,
        stage_leaf: Option<&str>,
    ) -> FsResult<Self> {
        use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
        options.validate_prefix()?;
        let mut components = Path::new(name).components();
        if diagnostic.file_name() != Some(name)
            || !matches!(components.next(), Some(std::path::Component::Normal(_)))
            || components.next().is_some()
        {
            return Err(FsError::invalid_path(diagnostic, "atomic target must be one leaf name"));
        }
        let retained = parent.try_clone().map_err(|error| crate::capability::io_error(error, diagnostic))?;
        let prior = match parent.symlink_metadata(name) {
            Ok(meta) if crate::capability::is_link(&meta) => {
                return Err(FsError::new(
                    FsErrorCode::UnexpectedLink,
                    "atomic target is a symbolic link",
                )
                .with_path(diagnostic))
            }
            Ok(meta) if meta.is_file() => Some(meta),
            Ok(_) => {
                return Err(FsError::new(
                    FsErrorCode::WrongKind,
                    "atomic target is not a regular file",
                )
                .with_path(diagnostic))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(crate::capability::io_error(error, diagnostic)),
        };
        let mut open = cap_std::fs::OpenOptions::new();
        open.write(true).create_new(true).follow(FollowSymlinks::No);
        // cap_std converts Permissions using the new file's attributes on
        // Windows. Carry the original hidden/system flags at creation time.
        #[cfg(windows)]
        if let Some(metadata) = prior.as_ref().filter(|_| options.preserve_permissions) {
            use cap_std::fs::{MetadataExt, OpenOptionsExt};
            const HIDDEN_OR_SYSTEM: u32 = 0x02 | 0x04;
            let flags = metadata.file_attributes() & HIDDEN_OR_SYSTEM;
            if flags != 0 {
                open.attributes(flags);
            }
        }
        let open_stage = |leaf: &str| parent.open_with(leaf, &open).map(cap_std::fs::File::into_std);
        let (temp_name, file) = if let Some(leaf) = stage_leaf {
            let file = open_stage(leaf).map_err(|error| crate::capability::io_error(error, diagnostic))?;
            (leaf.to_owned(), file)
        } else {
            claim_staging_file(&options.temp_prefix, open_stage).map_err(|failure| match failure {
                StagingClaimError::Occupied(_) => {
                    FsError::new(FsErrorCode::AlreadyExists, "atomic staging names are occupied")
                        .with_path(diagnostic)
                }
                StagingClaimError::Open { error, .. } => crate::capability::io_error(error, diagnostic),
            })?
        };
        let restore = if options.preserve_permissions {
            prior
                .map(|metadata| metadata.permissions().into_std(&file))
                .transpose()
                .map_err(|error| crate::capability::io_error(error, diagnostic))?
        } else {
            None
        };
        let parent_path = parent_dir(diagnostic)?;
        crate::io_scope::stage(&parent_path.join(&temp_name), diagnostic);
        Ok(Self {
            target: diagnostic.to_path_buf(),
            temp: parent_path.join(temp_name),
            parent: parent_path,
            file: Some(file),
            written: 0,
            failed: false,
            sync: options.sync,
            restore,
            limits: *limits,
            armed: true,
            authority: Some(retained),
        })
    }

    /// Appends to the staging file, refusing before the bytes land if they would
    /// push the file past [`FsLimits::max_file_bytes`].
    ///
    /// The check is on the running total and happens *first* on purpose: a limit
    /// enforced after the write has already consumed the disk space is a
    /// diagnostic, not a limit.
    pub fn write_all(&mut self, bytes: &[u8]) -> FsResult<()> {
        let Some(file) = self.file.as_mut() else {
            return Err(FsError::transaction_state(
                "atomic write has already been committed or aborted",
            ));
        };
        if self.failed {
            return Err(FsError::transaction_state("staged content is incomplete"));
        }
        self.failed = true;
        let next = self.written.checked_add(bytes.len() as u64).ok_or_else(|| {
            FsError::limit_exceeded("staged byte count overflowed a 64-bit counter")
        })?;
        self.limits.check_file_bytes(next)?;
        crate::io_scope::Tracked::new(file, &self.temp, self.written).write_all(bytes).map_err(|error| {
            FsError::from_io(&error, Some(&self.temp), "could not write staged content")
        })?;
        self.written = next;
        self.failed = false;
        Ok(())
    }

    /// Bytes accepted into the staging file so far.
    pub fn written(&self) -> u64 {
        self.written
    }

    /// The staging path, so a caller can name it in a log and a crash test can
    /// assert on the exact litter left behind.
    pub fn temp_path(&self) -> &Path {
        &self.temp
    }

    /// Restrict the staging handle before any private content is written.
    /// Callers on Windows apply their existing ACL before writing.
    pub fn set_private_mode(&mut self) -> FsResult<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file = self.file.as_ref().ok_or_else(|| FsError::transaction_state("atomic write is already settled"))?;
            let private = Permissions::from_mode(0o600);
            file.set_permissions(private.clone())
                .map_err(|error| FsError::from_io(&error, Some(&self.temp), "could not make staged secret private"))?;
            self.restore = Some(private);
        }
        Ok(())
    }

    pub(crate) fn set_cap_permissions(
        &mut self,
        permissions: cap_std::fs::Permissions,
    ) -> FsResult<()> {
        let file = self
            .file
            .as_ref()
            .ok_or_else(|| FsError::transaction_state("atomic write is already settled"))?;
        let permissions = permissions
            .into_std(file)
            .map_err(|error| crate::capability::io_error(error, &self.temp))?;
        self.set_permissions(permissions)
    }

    /// Override the mode applied to staged bytes before their durable publish.
    /// Recovery must publish the recorded bytes and permissions together.
    pub(crate) fn set_permissions(&mut self, permissions: Permissions) -> FsResult<()> {
        if self.file.is_none() {
            return Err(FsError::transaction_state("atomic write is already settled"));
        }
        self.restore = Some(permissions);
        Ok(())
    }

    /// Makes the staged content the target's content, all of it or none of it.
    ///
    /// Order is the whole point: flush the userspace buffer, stamp the preserved
    /// permissions, `fsync` (when [`AtomicWriteOptions::sync`]), close the
    /// handle, and only then rename.
    ///
    /// A rename that runs before the `fsync` can publish a name pointing at
    /// blocks that were never written — after a power cut the file exists, is
    /// the right length, and is full of zeros. The permissions are stamped
    /// *before* the flush rather than after so the attribute change rides the
    /// same metadata sync as the content; stamping afterwards would leave a
    /// window where the file survives a power cut with the wrong mode.
    ///
    /// Consumes `self` so the [`Drop`] cleanup cannot also run and delete a file
    /// that is now the target.
    pub fn commit(mut self) -> FsResult<FileMeta> {
        self.finish(|writer| {
            if let Some(parent) = &writer.authority {
                replace_atomic_at(parent, writer.temp.file_name().unwrap(), writer.target.file_name().unwrap(), &writer.target)
            } else {
                replace_atomic_from(&writer.temp, &writer.target)
            }
        })?;
        if let Some(parent) = &self.authority {
            parent
                .symlink_metadata(self.target.file_name().unwrap())
                .map(|metadata| crate::capability::file_meta(&metadata))
                .map_err(|error| crate::capability::io_error(error, &self.target))
        } else {
            FileMeta::read(&self.target)
        }
    }

    /// Seal and flush the stage, keeping it available for a later publish.
    pub fn prepare(&mut self) -> FsResult<()> {
        if !self.armed {
            return Err(FsError::transaction_state("atomic write has already been committed or aborted"));
        }
        if self.failed {
            return Err(FsError::transaction_state("staged content is incomplete"));
        }
        let Some(file) = self.file.as_mut() else { return Ok(()); };
        self.failed = true;
        file.flush().map_err(|error| {
            FsError::from_io(&error, Some(&self.temp), "could not flush staged content")
        })?;

        if let Some(permissions) = self.restore.as_ref() {
            // Safe with the handle still open on both platforms: access was
            // decided when the handle was opened, so a read-only stamp here does
            // not invalidate the `fsync` below.
            file.set_permissions(permissions.clone()).map_err(|error| {
                FsError::from_io(
                    &error,
                    Some(&self.temp),
                    "could not restore the target's permissions onto the staged file",
                )
            })?;
        }

        if self.sync {
            file.sync_all().map_err(|error| {
                FsError::from_io(&error, Some(&self.temp), "could not fsync staged content")
            })?;
        }
        drop(self.file.take());
        self.failed = false;
        Ok(())
    }

    fn finish(&mut self, publish: impl FnOnce(&Self) -> FsResult<()>) -> FsResult<()> {
        self.prepare()?;
        publish(self)?;
        crate::io_scope::operation("rename");
        crate::io_scope::replaced(&self.target);
        // The staging path no longer exists; anything that fails from here on
        // must not delete the file we just published.
        self.armed = false;

        if self.sync {
            if let Some(parent) = &self.authority {
                crate::capability::sync_dir(parent, &self.parent)?;
            } else {
                sync_dir(&self.parent)?;
            }
        }
        Ok(())
    }

    fn remove_stage(&self) -> FsResult<()> {
        if let Some(parent) = &self.authority {
            match parent.remove_file(self.temp.file_name().unwrap()) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(crate::capability::io_error(error, &self.temp)),
            }
        } else {
            remove_file_idempotent(&self.temp).map(|_| ())
        }
    }

    /// Throws the staged content away and leaves the target exactly as it was.
    ///
    /// Consumes `self` so the abandoned-path cleanup in [`Drop`] is reserved for
    /// the case it is actually for: a caller that returned early, panicked, or
    /// dropped the writer on an error path.
    pub fn abort(mut self) -> FsResult<()> {
        if !self.armed {
            return Ok(());
        }
        drop(self.file.take());
        let outcome = self.remove_stage();
        self.armed = false;
        outcome
    }
}

impl Drop for AtomicWrite {
    /// Deletes the staging file when the writer is dropped without a decision.
    ///
    /// Without this, every `?` on an error path between `begin` and `commit`
    /// leaves a hidden partial file in the user's source tree — and because the
    /// name is stable per process, the next attempt would collide with it.
    /// Errors are swallowed because a destructor has nobody to report to; the
    /// crash-consistent sweep in recovery is the backstop for a delete that the
    /// OS refuses here.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        drop(self.file.take());
        let _ = self.remove_stage();
    }
}

impl std::io::Write for AtomicWrite {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        AtomicWrite::write_all(self, bytes).map_err(std::io::Error::other)?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.file.as_mut().ok_or_else(|| std::io::Error::other("atomic writer is settled"))?.flush()
    }
}

fn replace_atomic_at(
    parent: &cap_std::fs::Dir,
    temp: &std::ffi::OsStr,
    target: &std::ffi::OsStr,
    diagnostic: &Path,
) -> FsResult<()> {
    use cap_fs_ext::DirExt;
    match parent.rename(temp, parent, target) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            let metadata = parent
                .symlink_metadata(target)
                .map_err(|error| crate::capability::io_error(error, diagnostic))?;
            if !metadata.is_file() || !metadata.permissions().readonly() {
                return Err(crate::capability::io_error(error, diagnostic));
            }
            let original = metadata.permissions();
            let mut writable = original.clone();
            writable.set_readonly(false);
            parent
                .set_symlink_permissions(target, writable)
                .map_err(|error| crate::capability::io_error(error, diagnostic))?;
            if let Err(error) = parent.rename(temp, parent, target) {
                let _ = parent.set_symlink_permissions(target, original);
                return Err(crate::capability::io_error(error, diagnostic));
            }
        }
        Err(error) => return Err(crate::capability::io_error(error, diagnostic)),
    }
    Ok(())
}

/// Flushes a directory entry so a rename survives a power cut.
///
/// **This is a real gap on Windows and it is not covered here.** On POSIX,
/// `fsync` on a directory handle is what makes a completed rename durable; a
/// power cut before it can leave the file's *data* on disk but the directory
/// entry still pointing at the old inode. This function does that on unix.
///
/// On Windows `std` cannot open a directory as a `File` at all — the flag that
/// permits it, `FILE_FLAG_BACKUP_SEMANTICS`, is only reachable through
/// `OpenOptionsExt::custom_flags`, and the resulting handle would need
/// `FlushFileBuffers`, which is a raw call this crate forbids itself
/// (`#![forbid(unsafe_code)]`, and the Windows FFI crate that exposes it is
/// entirely `unsafe`; this crate stopped declaring that dependency on
/// 2026-09-02, because declaring it while forbidding its only use is a
/// build-graph edge that buys nothing). So on
/// Windows this returns `Ok(())` without doing anything, including for a path
/// that does not exist.
///
/// The honest consequence: on Windows, a rename can be lost by a power cut even
/// though `sync` was requested. The file data is still `fsync`ed, so the failure
/// mode is "the write did not happen", never "the write half happened" — which
/// is the property the journal needs to classify and re-drive the transaction.
/// Recording that here beats a silent no-op that reads like a guarantee.
pub fn sync_dir(dir: &Path) -> FsResult<()> {
    sync_dir_impl(dir)
}

#[cfg(unix)]
fn sync_dir_impl(dir: &Path) -> FsResult<()> {
    let handle = File::open(dir)
        .map_err(|error| FsError::from_io(&error, Some(dir), "could not open directory"))?;
    handle
        .sync_all()
        .map_err(|error| FsError::from_io(&error, Some(dir), "could not fsync directory entry"))
}

/// See [`sync_dir`]: `std` cannot open a directory handle here, and the syscall
/// that would is behind `unsafe`, which this crate forbids.
#[cfg(not(unix))]
fn sync_dir_impl(_dir: &Path) -> FsResult<()> {
    Ok(())
}

/// Deletes a file, reporting `Ok(false)` when it was already gone.
///
/// Cleanup runs on paths that may have been cleaned already — by this process's
/// `Drop`, by a previous run's recovery, by the user. Treating "already absent"
/// as an error forces every caller to re-classify an `io::Error`, and the one
/// that forgets turns a successful abort into a failed transaction.
///
/// A read-only file is cleared and retried: on Windows the attribute blocks
/// deletion, and a staging file that inherited it from a read-only target would
/// otherwise be permanent litter that no later attempt can displace.
pub fn remove_file_idempotent(path: &Path) -> FsResult<bool> {
    let first = match fs::remove_file(path) {
        Ok(()) => return Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => error,
    };

    if first.kind() == std::io::ErrorKind::PermissionDenied {
        let existing = FileMeta::read(path)?;
        if existing.kind == FileKind::File && existing.read_only {
            clear_read_only(path)?;
            return match fs::remove_file(path) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(FsError::from_io(
                    &error,
                    Some(path),
                    "could not delete file after clearing its read-only flag",
                )),
            };
        }
    }

    Err(FsError::from_io(&first, Some(path), "could not delete file"))
}

/// The directory the staging file must live in.
///
/// An empty parent (a bare relative file name) becomes `.` rather than an empty
/// path, because joining onto `""` produces a path that opens in surprising
/// places.
fn parent_dir(target: &Path) -> FsResult<PathBuf> {
    match target.parent() {
        Some(parent) if parent.as_os_str().is_empty() => Ok(PathBuf::from(".")),
        Some(parent) => Ok(parent.to_path_buf()),
        None => Err(FsError::invalid_path(target, "target has no parent directory")),
    }
}

/// Confirms the staging directory exists and is a directory, creating the chain
/// only when the caller asked for it.
///
/// Uses link-following metadata deliberately: a project laid out under a
/// symlinked directory is ordinary, and refusing it here would be a containment
/// decision, which this crate does not make.
fn ensure_parent_directory(parent: &Path, create: bool) -> FsResult<()> {
    match fs::metadata(parent) {
        Ok(metadata) if metadata.is_dir() => Ok(()),
        Ok(_) => {
            Err(FsError::new(FsErrorCode::WrongKind, "parent path exists but is not a directory")
                .with_path(parent))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Err(FsError::new(
                    FsErrorCode::NotFound,
                    "parent directory does not exist and createParents is off",
                )
                .with_path(parent));
            }
            fs::create_dir_all(parent).map_err(|error| {
                FsError::from_io(&error, Some(parent), "could not create parent directories")
            })
        }
        Err(error) => {
            Err(FsError::from_io(&error, Some(parent), "could not inspect parent directory"))
        }
    }
}

/// Reads a path's permission set for later restoration.
fn read_permissions(path: &Path) -> FsResult<Permissions> {
    fs::metadata(path)
        .map(|metadata| metadata.permissions())
        .map_err(|error| FsError::from_io(&error, Some(path), "could not read permissions"))
}

/// Drops the read-only attribute so a delete or a replace can proceed.
fn clear_read_only(path: &Path) -> FsResult<()> {
    let mut permissions = read_permissions(path)?;
    if !permissions.readonly() {
        return Ok(());
    }
    // On Windows this clears exactly one attribute bit, which is the intent.
    // The lint warns about the POSIX meaning (mode becomes world-writable); the
    // only POSIX caller is the delete path, where the file is about to stop
    // existing, and the replace path immediately re-stamps the saved mode.
    #[allow(clippy::permissions_set_readonly_false)]
    permissions.set_readonly(false);
    fs::set_permissions(path, permissions)
        .map_err(|error| FsError::from_io(&error, Some(path), "could not clear read-only flag"))
}

/// Puts the read-only attribute back after a failed replace, so a refusal never
/// leaves the user's file less protected than it was.
fn set_read_only(path: &Path) -> FsResult<()> {
    let mut permissions = read_permissions(path)?;
    permissions.set_readonly(true);
    fs::set_permissions(path, permissions)
        .map_err(|error| FsError::from_io(&error, Some(path), "could not restore read-only flag"))
}

#[cfg(test)]
mod s1_single_door_tests {
    use super::*;

    /// Ș1 (28 Nov 2026): the single door keeps what the crates' own replace
    /// did: a read-only target (safe reset's protection record, a file the
    /// person locked) is refused and left exactly as it was.
    #[test]
    fn s1_the_single_door_refuses_a_read_only_target_and_leaves_it_untouched() {
        let dir = std::env::temp_dir().join(format!("codevalanche-fs-s1-readonly-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("locked.json");
        fs::write(&target, b"keep").unwrap();
        let mut locked = fs::metadata(&target).unwrap().permissions();
        locked.set_readonly(true);
        fs::set_permissions(&target, locked.clone()).unwrap();
        assert!(replace_file(&target, b"new").is_err());
        assert!(replace_private_file(&target, b"new").is_err());
        let staged = dir.join("staged.tmp");
        fs::write(&staged, b"new").unwrap();
        assert!(replace_writable_from(&staged, &target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep");
        assert!(fs::metadata(&target).unwrap().permissions().readonly());
        locked.set_readonly(false);
        fs::set_permissions(&target, locked).unwrap();
        replace_file(&target, b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    mod failure_tests {
        include!("atomic_failure_tests.rs");
    }

    /// A scratch directory under the OS temp dir, removed on drop even when it
    /// holds read-only files (which Windows refuses to delete otherwise).
    struct Scratch {
        path: PathBuf,
    }

    impl Scratch {
        fn new(test: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("codevalanche-fs-atomic-{test}-{}", std::process::id()));
            let _ = force_remove_tree(&path);
            fs::create_dir_all(&path).expect("create scratch directory");
            Self { path }
        }

        fn join(&self, name: &str) -> PathBuf {
            self.path.join(name)
        }

        fn entries(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.path)
                .expect("read scratch")
                .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }

        fn staging_leftovers(&self) -> Vec<String> {
            self.entries()
                .into_iter()
                .filter(|name| name.starts_with(DEFAULT_TEMP_PREFIX))
                .collect()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = force_remove_tree(&self.path);
        }
    }

    /// Clears read-only on every file under `root` with an explicit stack, then
    /// removes the tree. Recursion here would be depth-driven by the test data.
    fn force_remove_tree(root: &Path) -> std::io::Result<()> {
        if fs::symlink_metadata(root).is_err() {
            return Ok(());
        }
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let listing = match fs::read_dir(&dir) {
                Ok(listing) => listing,
                Err(_) => continue,
            };
            for entry in listing.flatten() {
                let path = entry.path();
                let kind = entry.file_type()?;
                if kind.is_dir() {
                    stack.push(path);
                } else {
                    let _ = clear_read_only(&path);
                }
            }
        }
        fs::remove_dir_all(root)
    }

    fn durable() -> AtomicWriteOptions {
        AtomicWriteOptions::durable()
    }

    #[cfg(unix)]
    #[test]
    fn recorded_permissions_publish_with_the_staged_bytes() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = Scratch::new("recorded-permissions");
        let target = scratch.join("file");
        fs::write(&target, b"after").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o777)).unwrap();
        let mut writer = AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).unwrap();
        writer.write_all(b"before").unwrap();
        writer.set_permissions(fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"after");
        assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o7777, 0o777);
        writer.commit().unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"before");
        assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o7777, 0o640);
    }

    #[test]
    fn content_round_trips_through_an_atomic_replacement() {
        let scratch = Scratch::new("round-trip");
        let target = scratch.join("note.txt");
        let meta =
            write_atomic(&target, b"hello world", &durable(), &FsLimits::DEFAULT).expect("write");
        assert_eq!(meta.kind, FileKind::File);
        assert_eq!(meta.size, 11);
        assert_eq!(fs::read(&target).expect("read"), b"hello world");
        assert!(scratch.staging_leftovers().is_empty(), "{:?}", scratch.entries());
    }

    #[test]
    fn an_empty_payload_produces_an_empty_file_not_a_missing_one() {
        let scratch = Scratch::new("empty-payload");
        let target = scratch.join("empty.bin");
        let meta = write_atomic(&target, b"", &durable(), &FsLimits::DEFAULT).expect("write");
        assert_eq!(meta.size, 0);
        assert_eq!(meta.kind, FileKind::File);
        assert!(target.exists());
    }

    #[test]
    fn replacing_a_longer_file_leaves_no_tail_of_the_old_content() {
        let scratch = Scratch::new("no-tail");
        let target = scratch.join("shrink.txt");
        fs::write(&target, vec![b'A'; 4096]).expect("seed");
        write_atomic(&target, b"tiny", &durable(), &FsLimits::DEFAULT).expect("write");
        assert_eq!(fs::read(&target).expect("read"), b"tiny");
    }

    #[test]
    fn streamed_chunks_accumulate_and_written_reports_the_total() {
        let scratch = Scratch::new("streamed");
        let target = scratch.join("stream.bin");
        let mut writer =
            AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("begin");
        assert_eq!(writer.written(), 0);
        writer.write_all(b"abc").expect("chunk 1");
        writer.write_all(b"defg").expect("chunk 2");
        assert_eq!(writer.written(), 7);
        // Nothing is visible at the target until commit.
        assert!(!target.exists());
        let meta = writer.commit().expect("commit");
        assert_eq!(meta.size, 7);
        assert_eq!(fs::read(&target).expect("read"), b"abcdefg");
    }

    #[test]
    fn the_staging_file_is_a_sibling_of_the_target() {
        let scratch = Scratch::new("sibling");
        let target = scratch.join("sib.txt");
        let writer = AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("begin");
        let temp = writer.temp_path().to_path_buf();
        assert_eq!(temp.parent(), target.parent(), "staging file left the target directory");
        assert!(temp
            .file_name()
            .and_then(|name| name.to_str())
            .expect("name")
            .starts_with(DEFAULT_TEMP_PREFIX));
        writer.abort().expect("abort");
    }

    #[test]
    fn staging_names_are_unique_within_one_process() {
        let scratch = Scratch::new("unique-names");
        let target = scratch.join("u.txt");
        let a = AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("a");
        let b = AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("b");
        assert_ne!(a.temp_path(), b.temp_path());
        assert_eq!(scratch.staging_leftovers().len(), 2);
        a.abort().expect("abort a");
        b.abort().expect("abort b");
        assert!(scratch.staging_leftovers().is_empty());
    }

    #[test]
    fn an_abandoned_write_leaves_no_staging_file_and_no_change() {
        let scratch = Scratch::new("abandoned");
        let target = scratch.join("keep.txt");
        fs::write(&target, b"original").expect("seed");
        let temp = {
            let mut writer =
                AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("begin");
            writer.write_all(b"half-written replacement").expect("write");
            writer.temp_path().to_path_buf()
            // dropped here without commit
        };
        assert!(!temp.exists(), "Drop must delete the staging file");
        assert_eq!(fs::read(&target).expect("read"), b"original");
        assert_eq!(scratch.entries(), vec!["keep.txt".to_owned()]);
    }

    #[test]
    fn abort_removes_the_staging_file_and_never_touches_the_target() {
        let scratch = Scratch::new("abort");
        let target = scratch.join("abort.txt");
        fs::write(&target, b"original").expect("seed");
        let mut writer =
            AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("begin");
        writer.write_all(b"discarded").expect("write");
        let temp = writer.temp_path().to_path_buf();
        writer.abort().expect("abort");
        assert!(!temp.exists());
        assert_eq!(fs::read(&target).expect("read"), b"original");
    }

    /// A killed process runs no destructors. `mem::forget` reproduces that
    /// exactly: the handle is never closed by us and `Drop` never runs.
    #[test]
    fn a_crash_before_commit_leaves_the_target_intact_and_sweepable_litter() {
        let scratch = Scratch::new("crash");
        let target = scratch.join("survivor.txt");
        fs::write(&target, b"the content that must survive").expect("seed");

        let mut writer =
            AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("begin");
        writer.write_all(&vec![b'X'; 5000]).expect("partial write");
        let temp = writer.temp_path().to_path_buf();
        std::mem::forget(writer);

        // The recoverable state: target untouched, one identifiable staging file.
        assert_eq!(fs::read(&target).expect("read"), b"the content that must survive");
        assert!(temp.exists(), "a crashed process leaves its staging file behind");
        assert_eq!(
            scratch.staging_leftovers(),
            vec![temp.file_name().expect("name").to_string_lossy().into_owned()]
        );

        // And a sweeper reclaims it without special knowledge.
        assert!(remove_file_idempotent(&temp).expect("sweep"));
        assert!(!remove_file_idempotent(&temp).expect("second sweep"));
        assert!(scratch.staging_leftovers().is_empty());
    }

    #[test]
    fn commit_over_an_existing_file_preserves_its_permissions() {
        let scratch = Scratch::new("preserve-perms");
        let target = scratch.join("locked.txt");
        fs::write(&target, b"before").expect("seed");
        let mut permissions = fs::metadata(&target).expect("meta").permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&target, permissions).expect("chmod");

        write_atomic(&target, b"after", &durable(), &FsLimits::DEFAULT).expect("write");

        assert_eq!(fs::read(&target).expect("read"), b"after");
        assert!(
            fs::metadata(&target).expect("meta").permissions().readonly(),
            "an edit must not be an accidental chmod"
        );
        assert!(scratch.staging_leftovers().is_empty());
    }

    #[test]
    fn a_read_only_target_is_still_replaceable() {
        let scratch = Scratch::new("read-only-target");
        let target = scratch.join("protected.txt");
        fs::write(&target, b"v1").expect("seed");
        let mut permissions = fs::metadata(&target).expect("meta").permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&target, permissions).expect("chmod");

        // Not preserving permissions: the replacement should still land, and the
        // read-only target must not be what blocks it.
        let options = AtomicWriteOptions { preserve_permissions: false, ..durable() };
        write_atomic(&target, b"v2", &options, &FsLimits::DEFAULT).expect("replace read-only");
        assert_eq!(fs::read(&target).expect("read"), b"v2");
    }

    #[test]
    fn preserve_permissions_off_does_not_inherit_the_read_only_flag() {
        let scratch = Scratch::new("perms-off");
        let target = scratch.join("freed.txt");
        fs::write(&target, b"v1").expect("seed");
        let mut permissions = fs::metadata(&target).expect("meta").permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&target, permissions).expect("chmod");

        let options = AtomicWriteOptions { preserve_permissions: false, ..durable() };
        let meta = write_atomic(&target, b"v2", &options, &FsLimits::DEFAULT).expect("write");
        assert!(!meta.read_only);
    }

    #[test]
    fn a_missing_parent_without_create_parents_is_not_found() {
        let scratch = Scratch::new("missing-parent");
        let target = scratch.join("nested").join("deep").join("file.txt");
        let error =
            write_atomic(&target, b"x", &durable(), &FsLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::NotFound);
        assert!(error.path.is_some());
        assert!(!target.exists());
    }

    #[test]
    fn create_parents_builds_the_whole_chain() {
        let scratch = Scratch::new("create-parents");
        let target = scratch.join("a").join("b").join("c.txt");
        let options = AtomicWriteOptions { create_parents: true, ..durable() };
        write_atomic(&target, b"deep", &options, &FsLimits::DEFAULT).expect("write");
        assert_eq!(fs::read(&target).expect("read"), b"deep");
    }

    #[test]
    fn a_parent_that_is_a_regular_file_is_wrong_kind() {
        let scratch = Scratch::new("file-parent");
        let blocker = scratch.join("blocker");
        fs::write(&blocker, b"not a directory").expect("seed");
        let target = blocker.join("child.txt");
        let error =
            write_atomic(&target, b"x", &durable(), &FsLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::WrongKind);
    }

    #[test]
    fn a_directory_target_is_wrong_kind_rather_than_a_confusing_rename_failure() {
        let scratch = Scratch::new("dir-target");
        let target = scratch.join("adir");
        fs::create_dir(&target).expect("mkdir");
        let error =
            write_atomic(&target, b"x", &durable(), &FsLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::WrongKind);
        assert!(scratch.staging_leftovers().is_empty());
    }

    #[test]
    fn a_symlink_target_is_refused_rather_than_silently_flattened() {
        let scratch = Scratch::new("symlink-target");
        let real = scratch.join("real.txt");
        fs::write(&real, b"real").expect("seed");
        let link = scratch.join("link.txt");
        if !try_symlink_file(&real, &link) {
            // Unprivileged Windows cannot create symlinks; nothing to assert.
            return;
        }
        let error =
            write_atomic(&link, b"new", &durable(), &FsLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::UnexpectedLink);
        assert_eq!(fs::read(&real).expect("read"), b"real");
    }

    fn try_symlink_file(source: &Path, link: &Path) -> bool {
        codevalanche_fs_journal_platform::symlink_file(source, link).is_ok()
    }

    #[test]
    fn an_oversize_payload_is_limit_exceeded_and_leaves_nothing_behind() {
        let scratch = Scratch::new("oversize");
        let target = scratch.join("big.bin");
        fs::write(&target, b"original").expect("seed");
        let payload = vec![0_u8; (FsLimits::TINY.max_file_bytes + 1) as usize];
        let error =
            write_atomic(&target, &payload, &durable(), &FsLimits::TINY).expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
        assert_eq!(fs::read(&target).expect("read"), b"original");
        assert!(scratch.staging_leftovers().is_empty(), "{:?}", scratch.entries());
    }

    #[test]
    fn exactly_at_the_limit_is_allowed_and_one_byte_past_it_is_not() {
        let scratch = Scratch::new("limit-boundary");
        let target = scratch.join("edge.bin");
        let limit = FsLimits::TINY.max_file_bytes as usize;

        write_atomic(&target, &vec![7_u8; limit], &durable(), &FsLimits::TINY)
            .expect("exactly at the limit must pass");
        assert_eq!(fs::metadata(&target).expect("meta").len(), limit as u64);

        let mut writer = AtomicWrite::begin(&target, &durable(), &FsLimits::TINY).expect("begin");
        writer.write_all(&vec![1_u8; limit]).expect("fill to the limit");
        let error = writer.write_all(b"!").expect_err("one byte past must refuse");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
        // The refusal did not corrupt the running total.
        assert_eq!(writer.written(), limit as u64);
    }

    #[test]
    fn the_limit_is_checked_across_chunks_not_per_chunk() {
        let scratch = Scratch::new("limit-across-chunks");
        let target = scratch.join("chunks.bin");
        let mut writer = AtomicWrite::begin(&target, &durable(), &FsLimits::TINY).expect("begin");
        let chunk = vec![0_u8; 16 * 1024];
        for _ in 0..4 {
            writer.write_all(&chunk).expect("within budget");
        }
        assert_eq!(writer.written(), FsLimits::TINY.max_file_bytes);
        assert_eq!(
            writer.write_all(&chunk).expect_err("fifth chunk").code,
            FsErrorCode::LimitExceeded
        );
    }

    #[test]
    fn a_temp_prefix_that_could_leave_the_directory_is_refused() {
        let scratch = Scratch::new("bad-prefix");
        let target = scratch.join("x.txt");
        let too_long = "p".repeat(65);
        for prefix in ["", "../escape-", "sub/dir-", "c:evil-", too_long.as_str()] {
            let options = AtomicWriteOptions { temp_prefix: prefix.to_owned(), ..durable() };
            match write_atomic(&target, b"x", &options, &FsLimits::DEFAULT) {
                Ok(_) => panic!("prefix {prefix:?} was accepted"),
                Err(error) => assert_eq!(error.code, FsErrorCode::InvalidPath, "prefix {prefix:?}"),
            }
        }
        assert!(!target.exists());
        assert!(scratch.entries().is_empty(), "{:?}", scratch.entries());
    }

    #[test]
    fn writing_after_the_handle_is_surrendered_is_a_state_error() {
        let scratch = Scratch::new("state-error");
        let target = scratch.join("state.txt");
        let mut writer =
            AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).expect("begin");
        drop(writer.file.take());
        let error = writer.write_all(b"x").expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::TransactionState);
    }

    /// Replacement must work without ever unlinking the destination first.
    #[test]
    fn std_rename_replaces_an_existing_file_on_this_platform() {
        let scratch = Scratch::new("rename-replaces");
        let source = scratch.join("source.txt");
        let destination = scratch.join("destination.txt");
        fs::write(&source, b"new").expect("seed source");
        fs::write(&destination, b"old").expect("seed destination");
        fs::rename(&source, &destination).expect("rename over an existing file");
        assert_eq!(fs::read(&destination).expect("read"), b"new");
        assert!(!source.exists());
    }

    #[test]
    fn replace_atomic_from_publishes_a_pre_staged_file() {
        let scratch = Scratch::new("replace-from");
        let staged = scratch.join(".creator-tmp-staged");
        let target = scratch.join("published.txt");
        fs::write(&staged, b"staged bytes").expect("seed");
        fs::write(&target, b"old bytes").expect("seed");
        replace_atomic_from(&staged, &target).expect("replace");
        assert_eq!(fs::read(&target).expect("read"), b"staged bytes");
        assert!(!staged.exists());
    }

    #[test]
    fn replace_atomic_from_defeats_a_read_only_destination() {
        let scratch = Scratch::new("replace-read-only");
        let staged = scratch.join(".creator-tmp-ro");
        let target = scratch.join("ro.txt");
        fs::write(&staged, b"fresh").expect("seed");
        fs::write(&target, b"stale").expect("seed");
        let mut permissions = fs::metadata(&target).expect("meta").permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&target, permissions).expect("chmod");

        replace_atomic_from(&staged, &target).expect("replace read-only destination");
        assert_eq!(fs::read(&target).expect("read"), b"fresh");
    }

    #[test]
    fn replace_atomic_from_reports_a_missing_source_as_not_found() {
        let scratch = Scratch::new("replace-missing");
        let staged = scratch.join(".creator-tmp-absent");
        let target = scratch.join("target.txt");
        fs::write(&target, b"untouched").expect("seed");
        let error = replace_atomic_from(&staged, &target).expect_err("must refuse");
        assert_eq!(error.code, FsErrorCode::NotFound);
        assert_eq!(fs::read(&target).expect("read"), b"untouched");
    }

    #[test]
    fn remove_file_idempotent_distinguishes_removed_from_already_absent() {
        let scratch = Scratch::new("idempotent-remove");
        let path = scratch.join("gone.txt");
        fs::write(&path, b"x").expect("seed");
        assert!(remove_file_idempotent(&path).expect("first"));
        assert!(!remove_file_idempotent(&path).expect("second"));
    }

    #[test]
    fn remove_file_idempotent_clears_a_read_only_flag_first() {
        let scratch = Scratch::new("remove-read-only");
        let path = scratch.join("stubborn.txt");
        fs::write(&path, b"x").expect("seed");
        let mut permissions = fs::metadata(&path).expect("meta").permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).expect("chmod");
        assert!(remove_file_idempotent(&path).expect("remove"));
        assert!(!path.exists());
    }

    #[test]
    fn remove_file_idempotent_refuses_a_directory_instead_of_flattening_it() {
        let scratch = Scratch::new("remove-dir");
        let path = scratch.join("adir");
        fs::create_dir(&path).expect("mkdir");
        let error = remove_file_idempotent(&path).expect_err("must refuse");
        assert!(
            matches!(error.code, FsErrorCode::WrongKind | FsErrorCode::PermissionDenied),
            "unexpected code {:?}",
            error.code
        );
        assert!(path.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn retained_parent_publication_and_drop_ignore_a_later_outside_symlink() {
        let scratch = Scratch::new("retained-parent");
        let parent_path = scratch.join("parent");
        let parked = scratch.join("parked");
        let outside = scratch.join("outside");
        fs::create_dir(&parent_path).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(parent_path.join("file"), b"before").unwrap();
        fs::write(outside.join("file"), b"outside precious").unwrap();
        let parent =
            cap_std::fs::Dir::open_ambient_dir(&parent_path, cap_std::ambient_authority()).unwrap();
        let mut writer = AtomicWrite::begin_at(
            &parent,
            std::ffi::OsStr::new("file"),
            &parent_path.join("file"),
            &AtomicWriteOptions::durable(),
            &FsLimits::DEFAULT,
        )
        .unwrap();
        fs::rename(&parent_path, &parked).unwrap();
        std::os::unix::fs::symlink(&outside, &parent_path).unwrap();
        writer.write_all(b"restored through retained handle").unwrap();
        writer.commit().unwrap();
        assert_eq!(fs::read(parked.join("file")).unwrap(), b"restored through retained handle");
        assert_eq!(fs::read(outside.join("file")).unwrap(), b"outside precious");
        let mut aborted = AtomicWrite::begin_at(
            &parent,
            std::ffi::OsStr::new("file"),
            &parent_path.join("file"),
            &AtomicWriteOptions::durable(),
            &FsLimits::DEFAULT,
        )
        .unwrap();
        aborted.write_all(b"discard").unwrap();
        let name = aborted.temp_path().file_name().unwrap();
        fs::write(outside.join(name), b"human same-name file").unwrap();
        let held_stage = parked.join(name);
        let human_stage = outside.join(name);
        drop(aborted);
        assert!(!held_stage.exists());
        assert_eq!(fs::read(human_stage).unwrap(), b"human same-name file");
    }

    #[test]
    fn sync_dir_succeeds_on_a_real_directory() {
        let scratch = Scratch::new("sync-dir");
        sync_dir(&scratch.path).expect("sync a directory that exists");
    }

    /// Two writers race the same target while a reader hammers it. The property
    /// under test is not who wins but that nobody ever observes a mixture.
    #[test]
    fn concurrent_writers_never_produce_a_mixed_file() {
        let scratch = Scratch::new("concurrent");
        let target = scratch.join("contended.bin");
        let alpha = vec![b'A'; 128 * 1024];
        let beta = vec![b'B'; 128 * 1024];
        fs::write(&target, &alpha).expect("seed");

        let stop = AtomicBool::new(false);
        let torn = AtomicU64::new(0);
        let reads = AtomicU64::new(0);
        let reader_started = std::sync::Barrier::new(2);
        // A `&Path` is `Copy`, so the writer closures can be `move` without
        // swallowing the `PathBuf` the assertions below still need.
        let path: &Path = target.as_path();

        std::thread::scope(|scope| {
            let reader = scope.spawn(|| {
                let first = fs::read(path).expect("initial reader sample");
                assert_eq!(first, alpha);
                reads.fetch_add(1, Ordering::Relaxed);
                reader_started.wait();
                while !stop.load(Ordering::Relaxed) {
                    // A read may legitimately fail mid-replacement on Windows
                    // (sharing violation). What it must never do is succeed with
                    // content that is neither payload.
                    if let Ok(seen) = fs::read(path) {
                        reads.fetch_add(1, Ordering::Relaxed);
                        if seen != alpha && seen != beta {
                            torn.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            });

            reader_started.wait();

            let writers: Vec<_> = [alpha.as_slice(), beta.as_slice()]
                .into_iter()
                .map(|payload| {
                    let reads = &reads;
                    scope.spawn(move || {
                        for _ in 0..25 {
                            let observed = reads.load(Ordering::Relaxed);
                            write_atomic(path, payload, &durable(), &FsLimits::DEFAULT)
                                .expect("concurrent write");
                            while reads.load(Ordering::Relaxed) == observed {
                                std::thread::yield_now();
                            }
                        }
                    })
                })
                .collect();
            for writer in writers {
                writer.join().expect("writer thread");
            }
            stop.store(true, Ordering::Relaxed);
            reader.join().expect("reader thread");
        });

        assert!(reads.load(Ordering::Relaxed) > 0, "the reader never observed the file");
        assert_eq!(torn.load(Ordering::Relaxed), 0, "a reader saw a mixed file");

        let final_content = fs::read(&target).expect("read");
        assert!(
            final_content == alpha || final_content == beta,
            "final content is neither payload (len {})",
            final_content.len()
        );
        assert!(scratch.staging_leftovers().is_empty(), "{:?}", scratch.staging_leftovers());
    }

    #[test]
    fn options_serialize_as_camel_case_for_the_typescript_side() {
        let json = serde_json::to_string(&AtomicWriteOptions::durable()).expect("serialize");
        assert!(json.contains("\"preservePermissions\":true"), "{json}");
        assert!(json.contains("\"createParents\":false"), "{json}");
        assert!(json.contains("\"tempPrefix\":\".creator-tmp-\""), "{json}");
        assert!(json.contains("\"sync\":true"), "{json}");

        let back: AtomicWriteOptions = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, AtomicWriteOptions::default());
        assert!(!AtomicWriteOptions::fast().sync);
        assert!(AtomicWriteOptions::fast().preserve_permissions);
    }

    #[test]
    fn a_fast_write_is_still_atomic() {
        let scratch = Scratch::new("fast-write");
        let target = scratch.join("cache.bin");
        fs::write(&target, b"old").expect("seed");
        write_atomic(&target, b"new", &AtomicWriteOptions::fast(), &FsLimits::DEFAULT)
            .expect("write");
        assert_eq!(fs::read(&target).expect("read"), b"new");
        assert!(scratch.staging_leftovers().is_empty());
    }
}

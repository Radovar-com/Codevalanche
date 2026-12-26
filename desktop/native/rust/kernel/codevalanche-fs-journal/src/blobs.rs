//! The content-addressed pre-image store: the copy of "what was there before"
//! that lets a rollback be trusted after a crash.
//!
//! Undo that reads the file it is undoing is not undo. When the process dies
//! halfway through replacing eleven files, the seventh file's original bytes
//! exist nowhere except here — so a pre-image is copied in, hashed, and
//! `fsync`ed *before* the first mutation of a transaction, and it is keyed by
//! content rather than by path so that two transactions touching the same
//! unchanged file cost one copy instead of two.
//!
//! ## Every read verifies
//!
//! A blob store that trusts its own filenames silently restores corruption: a
//! flipped bit in a pre-image turns a rollback into damage, and nothing in the
//! call chain can tell. Every read here re-hashes the bytes and refuses on
//! mismatch, so the worst outcome is a loud [`FsErrorCode::JournalCorrupt`]
//! instead of a quiet wrong answer written over the user's file.
//!
//! ## Durability is borrowed, not reimplemented
//!
//! Every publish in this module goes through [`crate::atomic`]: staged next to
//! its destination, `fsync`ed, then renamed. A second copy of that discipline
//! living here is a second copy that can drift — and the two ways a Windows
//! rename refuses (a read-only target, a platform that will not replace) are
//! already solved there, in one place, with tests.
//!
//! ## Layout
//!
//! `root/<2 hex>/<62 hex>`. Everything the store owns lives at exactly that
//! depth, so nothing here walks a tree — there is no recursion to bound because
//! there is no recursion.

use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::atomic::{remove_file_idempotent, write_atomic, AtomicWrite, AtomicWriteOptions};
use crate::error::{FsError, FsErrorCode, FsResult};
use crate::limits::FsLimits;
use crate::meta::{hash_bytes, hash_file, FileKind, FileMeta};

#[path = "blobs_checked.rs"]
mod checked;

/// Hex characters in a SHA-256 digest.
const DIGEST_HEX_LEN: usize = 64;

/// Digest characters that become the shard directory name.
///
/// Two, not zero and not four. A flat directory holding a hundred thousand
/// pre-images is pathological on NTFS: enumeration degrades badly and the
/// directory index becomes a contention point for every concurrent capture.
/// 256 shards keep a realistic store near a thousand entries per directory.
/// Four hex characters would buy 65 536 mostly-empty directories and an extra
/// metadata lookup on every single read — a worse trade at every store size
/// Codevalanche will ever see.
const SHARD_LEN: usize = 2;

/// Copy chunk. Matches the read size in [`crate::meta::hash_file`] so a capture
/// and a later verify touch the file the same way.
const COPY_BUFFER_BYTES: usize = 128 * 1024;
/// Most source files fit here: they are read without asking for a whole copy chunk.
const SMALL_BUFFER_BYTES: usize = 16 * 1024;

/// What a prune actually did, in the terms an operator asks about afterwards.
///
/// `corrupt` is the field that matters during an incident: a pre-image that no
/// longer hashes to its own name was going to fail a rollback later, quietly
/// and at the worst possible moment. Prune is the only routine that reads every
/// retained blob, so it is where that discovery gets made and reported.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneReport {
    /// Entries deleted: unreferenced blobs, corrupt blobs, and staging files
    /// orphaned by a process that died mid-capture.
    pub removed: usize,
    /// Bytes those deletions returned to the filesystem.
    pub freed_bytes: u64,
    /// Blobs in the keep-set that survived, having re-hashed to their own name.
    pub kept: usize,
    /// Digests whose stored bytes did not match their name. These were in the
    /// keep-set — something still references them — and they were removed
    /// anyway, because keeping a pre-image that cannot be restored only defers
    /// the failure to the rollback that needs it.
    pub corrupt: Vec<String>,
}

/// A content-addressed store of file pre-images.
///
/// Cheap to clone and safe to share across threads: the store holds no
/// in-memory index (`remembering` is for one turn's moment) and no open handles, so every method's view of the disk is
/// the disk's, not a cache another process could have invalidated behind it.
#[derive(Debug, Clone)]
pub struct BlobStore {
    root: PathBuf,
    checked: checked::Checked,
}

impl BlobStore {
    /// Opens or creates the store at `root`.
    ///
    /// A root that already exists as a file is refused rather than replaced.
    /// Pointing the pre-image store at a regular file is a configuration
    /// mistake, and clearing whatever is there to make room would destroy
    /// exactly the kind of data this module exists to protect.
    pub fn open(root: &Path) -> FsResult<Self> {
        // Follows a link deliberately: the root is chosen by the operator, and
        // a relocated AppData on Windows is routinely a junction. Links *inside*
        // the store need no such tolerance — content addressing makes a
        // redirected blob either byte-correct or a verify failure.
        match fs::metadata(root) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(FsError::new(
                    FsErrorCode::WrongKind,
                    "blob store root exists and is not a directory",
                )
                .with_path(root))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir_all(root).map_err(|error| {
                    FsError::from_io(&error, Some(root), "could not create the blob store root")
                })?;
            }
            Err(error) => {
                return Err(FsError::from_io(
                    &error,
                    Some(root),
                    "could not stat the blob store root",
                ))
            }
        }
        Ok(Self { root: root.to_path_buf(), checked: checked::Checked::default() })
    }

    /// The directory this store owns, for a caller assembling a state layout.
    #[inline]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Stores `bytes` and returns their digest.
    ///
    /// Idempotent by construction: the digest is the name, so a second put of
    /// the same content verifies the blob already there and writes nothing. That
    /// is what makes capturing pre-images for a thousand-file transaction
    /// affordable when nine hundred of those files are identical.
    pub fn put_bytes(&self, bytes: &[u8], limits: &FsLimits) -> FsResult<String> {
        limits.check_file_bytes(bytes.len() as u64)?;
        let digest = hash_bytes(bytes);
        let target = self.blob_path_unchecked(&digest);
        if self.holds(&digest, bytes.len() as u64, &target, limits)? {
            return Ok(digest);
        }
        write_atomic(&target, bytes, &blob_write_options(), limits)?;
        Ok(digest)
    }

    /// Captures the current bytes of `source` and returns their digest.
    ///
    /// Hashes the source, then copies it while hashing again, and refuses with
    /// [`FsErrorCode::StaleBaseline`] if the two disagree. The second hash is
    /// not paranoia about the disk — it is the only thing standing between a
    /// file edited mid-capture and a pre-image filed under a digest it does not
    /// contain, which is a rollback that restores the wrong bytes while every
    /// checksum in the journal agrees.
    ///
    /// The first hash also buys the common case: when the store already holds
    /// these bytes, the stored pre-image is verified and nothing is copied.
    pub fn put_file(&self, source: &Path, limits: &FsLimits) -> FsResult<String> {
        self.put_file_inner(source, limits, None)
    }

    /// Captures a new blob only if its full staged bytes fit the caller's
    /// remaining disk budget. Existing content does not spend the budget.
    /// Callers serialize store mutation while sharing this running budget.
    pub fn put_file_with_budget(
        &self,
        source: &Path,
        limits: &FsLimits,
        remaining: &mut u64,
    ) -> FsResult<String> {
        self.put_file_inner(source, limits, Some(remaining))
    }

    /// Captures the file already opened by a caller's containment check.
    ///
    /// Both hashing passes and every metadata query use this handle. The
    /// diagnostic path is used only in errors, so replacing that path cannot
    /// redirect the capture. The handle is rewound before each pass; its final
    /// position is unspecified. Only a newly published blob spends the budget.
    pub fn put_open_file_with_budget(
        &self,
        file: &mut fs::File,
        limits: &FsLimits,
        remaining: &mut u64,
        diagnostic: &Path,
    ) -> FsResult<String> {
        self.put_open_file_with_budget_status(file, limits, remaining, diagnostic, &mut false)
    }

    /// Distinguishes aggregate disk exhaustion from per-file and traversal limits
    /// without changing the public filesystem error protocol.
    pub(crate) fn put_open_file_with_budget_status(
        &self,
        file: &mut fs::File,
        limits: &FsLimits,
        remaining: &mut u64,
        diagnostic: &Path,
        disk_exhausted: &mut bool,
    ) -> FsResult<String> {
        let before = file.metadata().map_err(|error| {
            FsError::from_io(&error, Some(diagnostic), "could not stat the open file to capture")
        })?;
        if !before.is_file() {
            return Err(FsError::new(FsErrorCode::WrongKind, "expected a regular open file to capture")
                .with_path(diagnostic));
        }
        limits.check_file_bytes(before.len())?;
        file.rewind().map_err(|error| {
            FsError::from_io(&error, Some(diagnostic), "could not rewind the open file to capture")
        })?;
        let digest = stream_hashed(file, None, limits, diagnostic)?;
        check_open_file_unchanged(file, &before, diagnostic)?;
        let _alone = crate::turn_tree::files::one_writer(&digest);
        let target = self.blob_path_unchecked(&digest);
        if self.holds(&digest, before.len(), &target, limits)? {
            return Ok(digest);
        }
        if before.len() > *remaining {
            *disk_exhausted = true;
            return Err(FsError::limit_exceeded(
                "new pre-image exceeds remaining blob disk budget",
            )
            .with_path(diagnostic));
        }

        let mut copy_limits = *limits;
        copy_limits.max_file_bytes = copy_limits.max_file_bytes.min(*remaining);
        file.rewind().map_err(|error| {
            FsError::from_io(&error, Some(diagnostic), "could not rewind the open file to capture")
        })?;
        let mut writer = AtomicWrite::begin(&target, &blob_write_options(), &copy_limits)?;
        let copied = stream_hashed(file, Some(&mut writer), &copy_limits, diagnostic)?;
        if copied != digest {
            writer.abort()?;
            return Err(FsError::stale_baseline(
                diagnostic,
                format!(
                    "file changed while it was being captured: hashed {digest}, copied {copied}"
                ),
            ));
        }
        check_open_file_unchanged(file, &before, diagnostic)?;
        let copied_bytes = writer.written();
        writer.commit()?;
        *remaining = remaining.saturating_sub(copied_bytes);
        Ok(digest)
    }

    fn put_file_inner(
        &self,
        source: &Path,
        limits: &FsLimits,
        mut remaining: Option<&mut u64>,
    ) -> FsResult<String> {
        let meta = FileMeta::read(source)?;
        match meta.kind {
            FileKind::File => {}
            FileKind::Absent => return Err(FsError::not_found(source)),
            other => {
                return Err(FsError::new(
                    FsErrorCode::WrongKind,
                    format!("expected a file to capture, found a {}", other.as_str()),
                )
                .with_path(source))
            }
        }
        limits.check_file_bytes(meta.size)?;

        let digest = hash_file(source, limits)?;
        let target = self.blob_path_unchecked(&digest);
        if self.holds(&digest, meta.size, &target, limits)? {
            return Ok(digest);
        }

        let mut copy_limits = *limits;
        if let Some(available) = remaining.as_ref() {
            if meta.size > **available {
                return Err(FsError::limit_exceeded(
                    "new pre-image exceeds remaining blob disk budget",
                )
                .with_path(source));
            }
            copy_limits.max_file_bytes = copy_limits.max_file_bytes.min(**available);
        }
        let mut writer = AtomicWrite::begin(&target, &blob_write_options(), &copy_limits)?;
        let mut reader = fs::File::open(source).map_err(|error| {
            FsError::from_io(&error, Some(source), "could not open the file to capture")
        })?;
        // A failure below drops `writer`, whose destructor removes the staging
        // file; nothing half-captured is ever left under a digest.
        let copied = stream_hashed(&mut reader, Some(&mut writer), &copy_limits, source)?;
        if copied != digest {
            writer.abort()?;
            return Err(FsError::stale_baseline(
                source,
                format!(
                    "file changed while it was being captured: hashed {digest}, copied {copied}"
                ),
            ));
        }
        let copied_bytes = writer.written();
        writer.commit()?;
        if let Some(available) = remaining.as_mut() {
            **available = available.saturating_sub(copied_bytes);
        }
        Ok(digest)
    }

    /// True when the store holds this digest.
    ///
    /// An invalid digest is simply absent rather than an error: `has` asks a
    /// question, and the only honest answer to "do you hold this impossible
    /// digest" is no. Every entry point that *acts* on a digest validates it
    /// and refuses loudly instead.
    pub fn has(&self, digest: &str) -> bool {
        validate_digest(digest).is_ok() && is_regular_file(&self.blob_path_unchecked(digest))
    }

    /// Reads a blob, verifying that its bytes still hash to its name.
    ///
    /// Returns [`FsErrorCode::JournalCorrupt`] naming the digest on mismatch.
    /// The alternative — handing back whatever happened to be on disk — turns
    /// one bad sector into a rollback that overwrites a good file with garbage.
    pub fn get_bytes(&self, digest: &str, limits: &FsLimits) -> FsResult<Vec<u8>> {
        let path = self.blob_path(digest)?;
        let meta = self.require_blob(digest, &path)?;
        limits.check_file_bytes(meta.size)?;

        let mut file = fs::File::open(&path)
            .map_err(|error| FsError::from_io(&error, Some(&path), "could not open blob"))?;
        let mut bytes = Vec::with_capacity(meta.size as usize);
        file.read_to_end(&mut bytes)
            .map_err(|error| FsError::from_io(&error, Some(&path), "could not read blob"))?;
        // Re-checked against the bytes actually read: the file may have grown
        // between the stat and the read.
        limits.check_file_bytes(bytes.len() as u64)?;

        let actual = hash_bytes(&bytes);
        if actual != digest {
            return Err(corruption(digest, &actual, &path));
        }
        Ok(bytes)
    }

    /// Streams a blob into a caller-owned staging sink and verifies its digest.
    ///
    /// Bytes already written are unverified until this returns `Ok(())`. The
    /// caller must discard its staged output on error and publish only after
    /// successful verification. Memory use is bounded by a 128 KiB copy buffer.
    pub fn copy_verified_to(
        &self,
        digest: &str,
        writer: &mut impl Write,
        limits: &FsLimits,
    ) -> FsResult<()> {
        let source = self.blob_path(digest)?;
        let meta = self.require_blob(digest, &source)?;
        limits.check_file_bytes(meta.size)?;
        let mut reader = fs::File::open(&source)
            .map_err(|error| FsError::from_io(&error, Some(&source), "could not open blob"))?;
        let opened = reader.metadata().map_err(|error| {
            FsError::from_io(&error, Some(&source), "could not stat the open blob")
        })?;
        if !opened.is_file() {
            return Err(FsError::new(FsErrorCode::WrongKind, "expected a regular open blob")
                .with_path(&source));
        }
        limits.check_file_bytes(opened.len())?;
        let actual = stream_hashed_with_sink(
            &mut reader,
            |bytes| {
                writer.write_all(bytes).map_err(|error| {
                    FsError::from_io(&error, Some(&source), "could not copy blob into staging sink")
                })
            },
            limits,
            &source,
        )?;
        if actual != digest {
            return Err(corruption(digest, &actual, &source));
        }
        Ok(())
    }

    /// Writes a blob's content to `target`, atomically, creating parents.
    ///
    /// The digest is checked against the bytes as they are copied and *before*
    /// the rename, so a corrupt pre-image aborts with the target untouched.
    /// Verifying after publishing would mean the caller learns about the
    /// corruption from a file that already contains it.
    ///
    /// The target's permissions are carried onto the replacement: a rollback
    /// that silently un-read-onlys a protected file has changed something the
    /// user did not ask it to change.
    pub fn restore_to(&self, digest: &str, target: &Path, limits: &FsLimits) -> FsResult<()> {
        let options = AtomicWriteOptions { create_parents: true, ..AtomicWriteOptions::durable() };
        self.restore_to_with_options(digest, target, limits, &options, |_| Ok(()))
    }

    /// Shared recovery can identify its own interrupted staging files without
    /// changing the verified, streaming publication mechanism.
    pub(crate) fn restore_to_with_options(
        &self,
        digest: &str,
        target: &Path,
        limits: &FsLimits,
        options: &AtomicWriteOptions,
        prepare: impl FnOnce(&mut AtomicWrite) -> FsResult<()>,
    ) -> FsResult<()> {
        let source = self.blob_path(digest)?;
        let meta = self.require_blob(digest, &source)?;
        limits.check_file_bytes(meta.size)?;

        // `begin` owns the target-shape refusals — directory, symlink, missing
        // parent — so there is one implementation of "may this path be
        // replaced" rather than one per caller.
        let mut writer = AtomicWrite::begin(target, options, limits)?;
        let mut reader = fs::File::open(&source)
            .map_err(|error| FsError::from_io(&error, Some(&source), "could not open blob"))?;
        let actual = stream_hashed(&mut reader, Some(&mut writer), limits, &source)?;
        if actual != digest {
            writer.abort()?;
            return Err(corruption(digest, &actual, &source));
        }
        prepare(&mut writer)?;
        writer.commit()?;
        Ok(())
    }

    /// Total bytes the store occupies, including captures staged but not yet
    /// published.
    ///
    /// Deliberately not bounded by [`FsLimits::max_walk_entries`]: this is the
    /// number the caller compares against [`FsLimits::max_blob_store_bytes`] to
    /// decide whether to prune, and a size query that refused on large stores
    /// would blind exactly the stores that need pruning.
    pub fn size_bytes(&self) -> FsResult<u64> {
        let mut total: u64 = 0;
        for (dir, _) in self.shard_dirs()? {
            for entry in read_dir_entries(&dir)? {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        total = total.saturating_add(meta.len());
                    }
                }
            }
        }
        Ok(total)
    }

    /// n10 H2.5: the bytes [`Self::prune`] would free for this `keep`,
    /// without deleting anything (Settings > Disk space shows it before the
    /// owner chooses). Staging files and unnamed members count, as prune
    /// removes them too.
    pub fn size_outside(&self, keep: &BTreeSet<String>) -> FsResult<u64> {
        let mut total: u64 = 0;
        for (dir, shard) in self.shard_dirs()? {
            for entry in read_dir_entries(&dir)? {
                let Ok(meta) = entry.metadata() else { continue };
                if !meta.is_file() {
                    continue;
                }
                let digest = entry.file_name().to_str().and_then(|name| shard_member_digest(&shard, name));
                if !digest.is_some_and(|digest| keep.contains(&digest)) {
                    total = total.saturating_add(meta.len());
                }
            }
        }
        Ok(total)
    }

    /// Deletes every blob whose digest is not in `keep`, plus any orphaned
    /// staging file, and reports what went.
    ///
    /// Prune does exactly what it is told. It never consults
    /// [`FsLimits::max_blob_store_bytes`] — deciding *when* to collect is the
    /// caller's judgement, made from [`Self::size_bytes`], and a store that
    /// garbage-collects itself on a threshold of its own choosing is a store
    /// that can delete a pre-image a live transaction was about to need.
    ///
    /// Two passes, on purpose. The first only lists, so exhausting
    /// `max_walk_entries` refuses before anything has been deleted; a
    /// single-pass prune that ran out of budget halfway would have destroyed
    /// blobs it could not report. The second pass acts, and is not atomic — a
    /// collector never is — but it is idempotent and safe to re-run.
    ///
    /// Two things are deliberately survivable rather than fatal. A retained
    /// blob larger than `max_file_bytes`, or that cannot be read now, is kept
    /// *unverified*: prune will not delete a pre-image it could not read. And a file it
    /// cannot delete — on Windows, a staging file another process is writing
    /// this instant — is left alone and simply not counted; the next prune
    /// collects it.
    pub fn prune(&self, keep: &BTreeSet<String>, limits: &FsLimits) -> FsResult<PruneReport> {
        self.prune_checking(keep, limits, true)
    }

    /// `prune`; without `check` the copies kept are not read again, because what comes next
    /// under the same lock reads those it uses.
    pub(crate) fn prune_checking(&self, keep: &BTreeSet<String>, limits: &FsLimits, check: bool) -> FsResult<PruneReport> {
        let mut entries: Vec<(PathBuf, Option<String>, u64)> = Vec::new();
        let mut visited: usize = 0;
        for (dir, shard) in self.shard_dirs()? {
            visited += 1;
            for entry in read_dir_entries(&dir)? {
                visited += 1;
                if visited > limits.max_walk_entries {
                    return Err(FsError::limit_exceeded(format!(
                        "blob store holds more than {} entries; raise maxWalkEntries to prune it",
                        limits.max_walk_entries
                    )));
                }
                let Ok(meta) = entry.metadata() else {
                    continue; // vanished under us; there is nothing to collect
                };
                // Directories inside a shard are none of the store's business:
                // it only ever created files there.
                if !meta.is_file() {
                    continue;
                }
                let digest =
                    entry.file_name().to_str().and_then(|name| shard_member_digest(&shard, name));
                entries.push((entry.path(), digest, meta.len()));
            }
        }

        let mut report = PruneReport { removed: 0, freed_bytes: 0, kept: 0, corrupt: Vec::new() };
        for (path, digest, size) in entries {
            if let Some(digest) = digest.as_ref().filter(|digest| keep.contains(*digest)) {
                if !check || self.checked.has(digest) {
                    report.kept += 1;
                    continue;
                }
                match self.verify(digest, limits) {
                    Ok(true) => {
                        report.kept += 1;
                        continue;
                    }
                    Ok(false) => report.corrupt.push(digest.clone()),
                    // Already gone: another prune, or the same one re-run.
                    Err(error) if error.code == FsErrorCode::NotFound => continue,
                    // Too large to hash under this envelope, or unreadable now.
                    // Not grounds for deleting somebody's only copy of their old
                    // file, nor for refusing the save that asked for this prune.
                    Err(_) => {
                        report.kept += 1;
                        continue;
                    }
                }
            }
            if let Ok(true) = remove_file_idempotent(&path) {
                report.removed += 1;
                report.freed_bytes = report.freed_bytes.saturating_add(size);
            }
        }
        Ok(report)
    }

    /// Re-hashes a stored blob and answers whether it still matches its name.
    ///
    /// Returns `false` rather than an error on mismatch because verify is the
    /// question, not the use: a caller auditing the store wants a tally, while
    /// [`Self::get_bytes`] and [`Self::restore_to`] are about to act on the
    /// bytes and must refuse. A missing blob is [`FsErrorCode::NotFound`] —
    /// "absent" and "corrupt" are different problems with different fixes.
    pub fn verify(&self, digest: &str, limits: &FsLimits) -> FsResult<bool> {
        let path = self.blob_path(digest)?;
        self.require_blob(digest, &path)?;
        let mut reader = fs::File::open(&path)
            .map_err(|error| FsError::from_io(&error, Some(&path), "could not open blob"))?;
        let actual = stream_hashed(&mut reader, None, limits, &path)?;
        Ok(actual == digest)
    }

    /// Skips validation, which is sound only for a digest this crate just
    /// produced by hashing. Everything that takes a digest from outside goes
    /// through [`Self::blob_path`].
    fn blob_path_unchecked(&self, digest: &str) -> PathBuf {
        self.root.join(&digest[..SHARD_LEN]).join(&digest[SHARD_LEN..])
    }

    fn blob_path(&self, digest: &str) -> FsResult<PathBuf> {
        validate_digest(digest)?;
        Ok(self.blob_path_unchecked(digest))
    }

    fn require_blob(&self, digest: &str, path: &Path) -> FsResult<FileMeta> {
        let meta = FileMeta::read(path)?;
        match meta.kind {
            FileKind::File => Ok(meta),
            FileKind::Absent => Err(FsError::new(
                FsErrorCode::NotFound,
                format!("blob {digest} is not in the store"),
            )
            .with_path(path)),
            other => Err(FsError::new(
                FsErrorCode::WrongKind,
                format!("blob {digest} is stored as a {}", other.as_str()),
            )
            .with_path(path)),
        }
    }

    /// The shard directories, which are the only places the store ever wrote
    /// and therefore the only places it is entitled to delete from. A foreign
    /// file dropped into the root is left alone.
    fn shard_dirs(&self) -> FsResult<Vec<(PathBuf, String)>> {
        let mut dirs: Vec<(PathBuf, String)> = Vec::new();
        for entry in read_dir_entries(&self.root)? {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.len() != SHARD_LEN || !name.bytes().all(is_lower_hex) {
                continue;
            }
            if entry.metadata().map(|meta| meta.is_dir()).unwrap_or(false) {
                dirs.push((entry.path(), name));
            }
        }
        // Sorted so that a prune over the same disk state produces the same
        // report twice.
        dirs.sort();
        Ok(dirs)
    }
}

/// How a blob is published.
///
/// `create_parents` because the shard directory is created on first use rather
/// than all 256 up front. `preserve_permissions` off because a blob has no
/// prior existence whose mode is worth carrying — the early-return on an
/// existing digest means this only ever writes a file that does not yet exist.
fn blob_write_options() -> AtomicWriteOptions {
    AtomicWriteOptions {
        preserve_permissions: false,
        create_parents: true,
        ..AtomicWriteOptions::durable()
    }
}

/// Rejects anything that is not exactly 64 lowercase hex characters.
///
/// The digest becomes a path component, so an unvalidated digest is a traversal
/// primitive: `..` or `../../etc/passwd` arriving from a hand-edited journal
/// record would let a restore write wherever the author pointed. Uppercase is
/// refused too — on a case-insensitive filesystem `AB…` and `ab…` are the same
/// file, so accepting both would give one blob two names and quietly break the
/// idempotence the store's cost model depends on.
fn validate_digest(digest: &str) -> FsResult<()> {
    if digest.len() != DIGEST_HEX_LEN {
        return Err(FsError::invalid_path(
            digest,
            format!("digest must be exactly {DIGEST_HEX_LEN} hex characters, got {}", digest.len()),
        ));
    }
    if !digest.bytes().all(is_lower_hex) {
        return Err(FsError::invalid_path(
            digest,
            "digest must be lowercase hex; it is used directly as a path component",
        ));
    }
    Ok(())
}

#[inline]
fn is_lower_hex(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'a'..=b'f')
}

/// Reassembles the full digest of a file sitting in a shard directory, or
/// `None` when the name is not one the store published — a staging file left by
/// a dead process, or litter somebody else dropped in.
fn shard_member_digest(shard: &str, name: &str) -> Option<String> {
    if name.len() != DIGEST_HEX_LEN - SHARD_LEN || !name.bytes().all(is_lower_hex) {
        return None;
    }
    Some(format!("{shard}{name}"))
}

fn corruption(expected: &str, actual: &str, path: &Path) -> FsError {
    FsError::journal_corrupt(format!(
        "blob {expected} hashes to {actual}; the stored pre-image is not the one it claims to be"
    ))
    .with_path(path)
}

fn is_regular_file(path: &Path) -> bool {
    FileMeta::read(path).map(|meta| meta.kind.is_regular_file()).unwrap_or(false)
}

fn read_dir_entries(dir: &Path) -> FsResult<Vec<fs::DirEntry>> {
    let iter = fs::read_dir(dir)
        .map_err(|error| FsError::from_io(&error, Some(dir), "could not list directory"))?;
    let mut entries = Vec::new();
    for entry in iter {
        entries.push(entry.map_err(|error| {
            FsError::from_io(&error, Some(dir), "could not read directory entry")
        })?);
    }
    Ok(entries)
}

pub(crate) fn check_open_file_unchanged(
    file: &fs::File,
    before: &fs::Metadata,
    diagnostic: &Path,
) -> FsResult<()> {
    let after = file.metadata().map_err(|error| {
        FsError::from_io(&error, Some(diagnostic), "could not stat the captured open file")
    })?;
    if after.len() != before.len() || after.modified().ok() != before.modified().ok() {
        return Err(FsError::stale_baseline(
            diagnostic,
            "open file metadata changed while its pre-image was being captured",
        ));
    }
    Ok(())
}

/// Copies `reader` through the hasher and, when asked, into a staged
/// replacement, enforcing the size limit as it goes.
///
/// Checking the limit per chunk rather than once from the stat means a file
/// that grows while it is being read still stops at the budget, instead of
/// filling the disk with a pre-image nobody bounded.
pub(crate) fn stream_hashed(
    reader: &mut fs::File,
    mut sink: Option<&mut AtomicWrite>,
    limits: &FsLimits,
    source_path: &Path,
) -> FsResult<String> {
    stream_hashed_with_sink(
        reader,
        |bytes| {
            if let Some(sink) = sink.as_mut() {
                AtomicWrite::write_all(&mut **sink, bytes)?;
            }
            Ok(())
        },
        limits,
        source_path,
    )
}

fn stream_hashed_with_sink(
    reader: &mut impl Read,
    mut sink: impl FnMut(&[u8]) -> FsResult<()>,
    limits: &FsLimits,
    source_path: &Path,
) -> FsResult<String> {
    let mut hasher = codevalanche_sha256::Sha256::new();
    let mut small = [0_u8; SMALL_BUFFER_BYTES];
    let mut large = Vec::new();
    let mut total: u64 = 0;
    loop {
        let buffer = if total < SMALL_BUFFER_BYTES as u64 {
            &mut small[..]
        } else {
            large.resize(COPY_BUFFER_BYTES, 0);
            &mut large[..]
        };
        let read = reader.read(buffer).map_err(|error| {
            FsError::from_io(&error, Some(source_path), "could not read source bytes")
        })?;
        if read == 0 {
            break;
        }
        total += read as u64;
        limits.check_file_bytes(total)?;
        hasher.update(&buffer[..read]);
        sink(&buffer[..read])?;
    }
    Ok(codevalanche_sha256::to_hex(&hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::atomic::DEFAULT_TEMP_PREFIX;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    /// Scratch space that removes itself even when the test fails, so a red run
    /// does not leave the machine dirtier than it found it.
    pub(super) struct Scratch {
        path: PathBuf,
    }

    impl Scratch {
        pub(super) fn new(name: &str) -> Self {
            let unique = TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "codevalanche-fs-journal-blobs-{name}-{}-{unique}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create scratch directory");
            Self { path }
        }

        fn join(&self, rest: &str) -> PathBuf {
            self.path.join(rest)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    pub(super) fn open_store(scratch: &Scratch) -> BlobStore {
        BlobStore::open(&scratch.join("blobs")).expect("open store")
    }

    pub(super) fn payload(len: usize) -> Vec<u8> {
        (0..len).map(|index| (index % 251) as u8).collect()
    }

    pub(super) fn keep_set(digests: &[&str]) -> BTreeSet<String> {
        digests.iter().map(|digest| (*digest).to_owned()).collect()
    }

    pub(super) fn blob_file(store: &BlobStore, digest: &str) -> PathBuf {
        store.root().join(&digest[..2]).join(&digest[2..])
    }

    /// Files sitting in a shard directory that are not blobs: staging litter.
    fn litter(store: &BlobStore) -> Vec<PathBuf> {
        let mut found = Vec::new();
        for (dir, shard) in store.shard_dirs().expect("shards") {
            for entry in read_dir_entries(&dir).expect("entries") {
                let name = entry.file_name().to_str().expect("utf8 name").to_owned();
                if shard_member_digest(&shard, &name).is_none() {
                    found.push(entry.path());
                }
            }
        }
        found
    }

    #[test]
    fn round_trips_empty_small_and_one_mebibyte_payloads() {
        let scratch = Scratch::new("round-trip");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;

        for bytes in [payload(0), payload(11), payload(1024 * 1024)] {
            let digest = store.put_bytes(&bytes, &limits).expect("put");
            assert_eq!(digest, hash_bytes(&bytes));
            assert!(store.has(&digest));
            assert_eq!(store.get_bytes(&digest, &limits).expect("get"), bytes);
            assert!(store.verify(&digest, &limits).expect("verify"));
        }

        // The empty blob is a real blob, not a special case.
        let empty = hash_bytes(b"");
        assert!(store.has(&empty));
        assert!(store.get_bytes(&empty, &limits).expect("get empty").is_empty());
        assert!(litter(&store).is_empty());
    }

    #[test]
    fn layout_splits_after_two_hex_characters() {
        let scratch = Scratch::new("layout");
        let store = open_store(&scratch);
        let digest = store.put_bytes(b"abc", &FsLimits::DEFAULT).expect("put");
        assert_eq!(digest, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

        let expected = store.root().join("ba").join(&digest[2..]);
        assert!(expected.is_file(), "blob is not at {}", expected.display());
        assert_eq!(digest[2..].len(), 62);
    }

    #[test]
    fn a_second_put_of_known_bytes_writes_nothing() {
        let scratch = Scratch::new("idempotent");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let bytes = payload(4096);

        let first = store.put_bytes(&bytes, &limits).expect("first put");

        let path = blob_file(&store, &first);
        let original_time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(123_456);
        fs::File::options().write(true).open(&path).expect("open blob")
            .set_modified(original_time).expect("stamp existing blob");
        let stamp = fs::metadata(&path).expect("blob metadata").modified().expect("mtime");

        let second = store.put_bytes(&bytes, &limits).expect("second put");
        assert_eq!(first, second);
        assert_eq!(fs::metadata(&path).expect("blob metadata").modified().expect("mtime"), stamp);

        // Same story through put_file: healthy deduplication must not rewrite.
        let source = scratch.join("source.bin");
        fs::write(&source, &bytes).expect("write source");
        let third = store.put_file(&source, &limits).expect("put_file");
        assert_eq!(third, first);
        assert_eq!(fs::read(&path).expect("read blob"), bytes);
        assert_eq!(fs::metadata(&path).expect("blob metadata").modified().expect("mtime"), stamp);
    }

    #[test]
    fn both_capture_paths_refuse_a_corrupt_existing_preimage() {
        let scratch = Scratch::new("corrupt-deduplication");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let original = b"original intact source";
        let digest = store.put_bytes(original, &limits).expect("initial capture");
        let path = blob_file(&store, &digest);
        fs::write(&path, b"corrupt preimage").expect("corrupt stored bytes");
        let bytes_error = store.put_bytes(original, &limits)
            .expect_err("deduplication must verify the existing preimage");
        assert_eq!(bytes_error.code, FsErrorCode::JournalCorrupt);
        let source = scratch.join("source.bin");
        fs::write(&source, original).expect("intact source");
        let file_error = store.put_file(&source, &limits)
            .expect_err("file capture must verify the existing preimage");
        assert_eq!(file_error.code, FsErrorCode::JournalCorrupt);
        assert_eq!(fs::read(&path).expect("corruption retained for diagnosis"), b"corrupt preimage");
    }

    #[test]
    fn corruption_is_caught_by_get_verify_and_restore() {
        let scratch = Scratch::new("corruption");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let digest = store.put_bytes(b"the original bytes", &limits).expect("put");
        fs::write(blob_file(&store, &digest), b"the tampered bytes").expect("tamper");

        let error = store.get_bytes(&digest, &limits).expect_err("get must refuse");
        assert_eq!(error.code, FsErrorCode::JournalCorrupt);
        assert!(error.detail.contains(&digest), "detail must name the digest: {}", error.detail);

        assert!(!store.verify(&digest, &limits).expect("verify runs"));

        let target = scratch.join("restored.txt");
        let error = store.restore_to(&digest, &target, &limits).expect_err("restore must refuse");
        assert_eq!(error.code, FsErrorCode::JournalCorrupt);
        assert!(!target.exists(), "a corrupt blob must not leave a target behind");
        assert_eq!(
            fs::read_dir(&scratch.path).expect("list").count(),
            1,
            "the aborted restore left a staging file behind"
        );
    }

    #[test]
    fn digest_validation_refuses_traversal_and_malformed_names() {
        let scratch = Scratch::new("validation");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;

        let sixty_four = "a".repeat(64);
        let too_long = format!("{sixty_four}a");
        let uppercase = "A".repeat(64);
        let with_separator = format!("{}/{}", "a".repeat(31), "b".repeat(32));
        let padded_traversal = format!("..{}", "a".repeat(62));
        let non_hex = "g".repeat(64);
        let bad: [&str; 9] = [
            "..",
            "../../etc/passwd",
            "",
            &sixty_four[..63],
            &too_long,
            &uppercase,
            &with_separator,
            &padded_traversal,
            &non_hex,
        ];

        for digest in bad {
            assert!(!store.has(digest), "has() accepted {digest:?}");
            let refusals = [
                store.get_bytes(digest, &limits).expect_err("get"),
                store.verify(digest, &limits).expect_err("verify"),
                store.restore_to(digest, &scratch.join("out.txt"), &limits).expect_err("restore"),
            ];
            for error in refusals {
                assert_eq!(error.code, FsErrorCode::InvalidPath, "for digest {digest:?}");
                assert!(!error.detail.is_empty());
            }
        }

        // Nothing escaped and nothing was created on the way out.
        assert_eq!(store.size_bytes().expect("size"), 0);
        assert!(!scratch.join("out.txt").exists());
        assert!(!scratch.join("etc").exists());
    }

    #[test]
    fn missing_blobs_are_not_found_rather_than_corrupt() {
        let scratch = Scratch::new("missing");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let digest = hash_bytes(b"never stored");

        assert!(!store.has(&digest));
        assert_eq!(store.get_bytes(&digest, &limits).expect_err("get").code, FsErrorCode::NotFound);
        assert_eq!(store.verify(&digest, &limits).expect_err("verify").code, FsErrorCode::NotFound);
        assert_eq!(
            store.restore_to(&digest, &scratch.join("x.txt"), &limits).expect_err("restore").code,
            FsErrorCode::NotFound
        );
    }

    #[test]
    fn restore_creates_parents_and_reproduces_the_bytes() {
        let scratch = Scratch::new("restore");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let bytes = payload(300 * 1024);
        let digest = store.put_bytes(&bytes, &limits).expect("put");

        let target = scratch.join("deep").join("nested").join("tree").join("file.bin");
        store.restore_to(&digest, &target, &limits).expect("restore");
        assert_eq!(fs::read(&target).expect("read restored"), bytes);

        // Restoring over an existing file replaces it and leaves no staging
        // leftovers beside it.
        fs::write(&target, b"stale").expect("overwrite");
        store.restore_to(&digest, &target, &limits).expect("restore again");
        assert_eq!(fs::read(&target).expect("read restored"), bytes);
        let siblings: Vec<_> = fs::read_dir(target.parent().expect("parent"))
            .expect("list")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(siblings.len(), 1, "staging leftovers: {siblings:?}");
    }

    #[test]
    fn restore_refuses_a_directory_target() {
        let scratch = Scratch::new("restore-dir");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let digest = store.put_bytes(b"content", &limits).expect("put");
        let target = scratch.join("a-directory");
        fs::create_dir_all(&target).expect("create dir");

        let error = store.restore_to(&digest, &target, &limits).expect_err("restore");
        assert_eq!(error.code, FsErrorCode::WrongKind);
        assert!(target.is_dir(), "the directory must survive the refusal");
    }

    #[test]
    fn put_file_captures_bytes_and_refuses_non_files() {
        let scratch = Scratch::new("put-file");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;

        let source = scratch.join("capture.bin");
        let bytes = payload(200_000);
        fs::write(&source, &bytes).expect("write source");
        let digest = store.put_file(&source, &limits).expect("put_file");
        assert_eq!(digest, hash_bytes(&bytes));
        assert_eq!(store.get_bytes(&digest, &limits).expect("get"), bytes);
        assert!(litter(&store).is_empty(), "publish must leave no staging file");

        let missing = scratch.join("no-such-file.bin");
        assert_eq!(
            store.put_file(&missing, &limits).expect_err("missing").code,
            FsErrorCode::NotFound
        );

        let directory = scratch.join("a-dir");
        fs::create_dir_all(&directory).expect("create dir");
        assert_eq!(
            store.put_file(&directory, &limits).expect_err("directory").code,
            FsErrorCode::WrongKind
        );
    }

    #[test]
    fn put_open_file_rewinds_and_charges_only_new_content() {
        use std::io::{Seek, SeekFrom};

        let scratch = Scratch::new("open-file-budget");
        let store = open_store(&scratch);
        let source = scratch.join("source.bin");
        let bytes = payload(COPY_BUFFER_BYTES + 17);
        fs::write(&source, &bytes).expect("write source");
        let mut file = fs::File::open(&source).expect("open source");
        file.seek(SeekFrom::End(0)).expect("start away from zero");
        let mut remaining = bytes.len() as u64;
        let digest = store
            .put_open_file_with_budget(&mut file, &FsLimits::DEFAULT, &mut remaining, &source)
            .expect("capture open file");
        assert_eq!(digest, hash_bytes(&bytes));
        assert_eq!(remaining, 0);
        assert_eq!(store.get_bytes(&digest, &FsLimits::DEFAULT).expect("read blob"), bytes);
        assert_eq!(
            store
                .put_open_file_with_budget(&mut file, &FsLimits::DEFAULT, &mut remaining, &source)
                .expect("known content spends no budget"),
            digest
        );
        assert_eq!(remaining, 0);

        fs::write(&source, b"different bytes").expect("replace content");
        let error = store
            .put_open_file_with_budget(&mut file, &FsLimits::DEFAULT, &mut remaining, &source)
            .expect_err("new content must fit budget");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
        assert!(litter(&store).is_empty());
    }

    #[test]
    fn retained_handle_dedup_refuses_corruption_before_zero_budget_reuse() {
        let scratch = Scratch::new("retained-corrupt-dedup");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let original = b"original retained source";
        let source = scratch.join("source.bin");
        fs::write(&source, original).expect("write intact source");
        let digest = store.put_bytes(original, &limits).expect("capture original");
        let stored = blob_file(&store, &digest);
        fs::write(&stored, b"corrupt stored preimage").expect("poison stored blob");
        let mut file = fs::File::open(&source).expect("retain actual source handle");
        let mut remaining = 0;
        let mut exhausted = false;
        let error = store.put_open_file_with_budget_status(
            &mut file, &limits, &mut remaining, &source, &mut exhausted,
        ).expect_err("an existing filename is not proof of intact content");
        assert_eq!(error.code, FsErrorCode::JournalCorrupt);
        assert_eq!(remaining, 0);
        assert!(!exhausted, "corruption must not evict unrelated turn history");
        let error = store.put_open_file_with_budget(
            &mut file, &limits, &mut remaining, &source,
        ).expect_err("the public retained-handle path must verify deduplication too");
        assert_eq!(error.code, FsErrorCode::JournalCorrupt);
        assert_eq!(fs::read(&stored).expect("retain diagnostic evidence"), b"corrupt stored preimage");
        assert_eq!(fs::read(&source).expect("source unchanged"), original);
        assert!(litter(&store).is_empty());
    }

    #[test]
    fn retained_handle_healthy_dedup_verifies_without_rewriting_or_charging_budget() {
        let scratch = Scratch::new("retained-healthy-dedup");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let original = b"intact retained source";
        let source = scratch.join("source.bin");
        fs::write(&source, original).expect("write source");
        let digest = store.put_bytes(original, &limits).expect("capture original");
        let stored = blob_file(&store, &digest);
        let stamp = std::time::UNIX_EPOCH + std::time::Duration::from_secs(123_456);
        fs::File::options().write(true).open(&stored).expect("open blob")
            .set_modified(stamp).expect("stamp healthy existing blob");
        let before = fs::metadata(&stored).expect("metadata").modified().expect("mtime");
        let mut file = fs::File::open(&source).expect("retain source handle");
        let mut remaining = 0;
        let mut exhausted = false;
        assert_eq!(store.put_open_file_with_budget_status(
            &mut file, &limits, &mut remaining, &source, &mut exhausted,
        ).expect("verified healthy existing content needs no new allocation"), digest);
        assert_eq!(remaining, 0);
        assert!(!exhausted);
        assert_eq!(fs::metadata(&stored).expect("metadata").modified().expect("mtime"), before);
        assert_eq!(fs::read(&stored).expect("healthy contents"), original);
    }

    #[cfg(unix)]
    #[test]
    fn put_open_file_never_reopens_a_path_replaced_by_an_outside_symlink() {
        use std::os::unix::fs::symlink;

        let scratch = Scratch::new("open-file-path-swap");
        let store = open_store(&scratch);
        let source = scratch.join("source.bin");
        let outside = scratch.join("outside.bin");
        fs::write(&source, b"authorized original bytes").expect("write original");
        fs::write(&outside, b"outside secret bytes").expect("write outside");
        let mut file = fs::File::open(&source).expect("retain original handle");
        fs::remove_file(&source).expect("unlink source");
        symlink(&outside, &source).expect("replace source with outside symlink");

        let mut remaining = 1024;
        let digest = store
            .put_open_file_with_budget(&mut file, &FsLimits::DEFAULT, &mut remaining, &source)
            .expect("capture retained original");
        assert_eq!(digest, hash_bytes(b"authorized original bytes"));
        assert_eq!(
            store.get_bytes(&digest, &FsLimits::DEFAULT).expect("read captured blob"),
            b"authorized original bytes"
        );
        assert!(!store.has(&hash_bytes(b"outside secret bytes")));
        assert_eq!(fs::read(&outside).expect("outside untouched"), b"outside secret bytes");
    }

    #[test]
    fn copy_verified_to_streams_bounded_chunks_and_refuses_corrupt_content() {
        #[derive(Default)]
        struct CountingWriter {
            bytes: usize,
            chunks: usize,
            largest_chunk: usize,
        }
        impl std::io::Write for CountingWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.bytes += bytes.len();
                self.chunks += 1;
                self.largest_chunk = self.largest_chunk.max(bytes.len());
                Ok(bytes.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let scratch = Scratch::new("verified-stream");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let bytes = payload(COPY_BUFFER_BYTES * 3 + 11);
        let digest = store.put_bytes(&bytes, &limits).expect("put blob");
        let mut sink = CountingWriter::default();
        store.copy_verified_to(&digest, &mut sink, &limits).expect("verified streaming copy");
        assert_eq!(sink.bytes, bytes.len());
        assert!(sink.chunks >= 4);
        assert!(sink.largest_chunk <= COPY_BUFFER_BYTES);

        fs::write(blob_file(&store, &digest), b"corrupted").expect("corrupt blob");
        let error = store
            .copy_verified_to(&digest, &mut CountingWriter::default(), &limits)
            .expect_err("corrupt content must never report a verified copy");
        assert_eq!(error.code, FsErrorCode::JournalCorrupt);
    }

    #[test]
    fn open_capture_and_verified_copy_enforce_file_limits_before_writing() {
        let scratch = Scratch::new("handle-stream-limits");
        let store = open_store(&scratch);
        let source = scratch.join("oversized.bin");
        let mut file = fs::File::create(&source).expect("create sparse source");
        file.set_len(1024 * 1024 * 1024).expect("one GiB sparse source");
        let mut remaining = u64::MAX;
        let error = store
            .put_open_file_with_budget(&mut file, &FsLimits::DEFAULT, &mut remaining, &source)
            .expect_err("oversized open file must be refused before reading");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
        assert_eq!(remaining, u64::MAX);

        let bytes = payload(FsLimits::TINY.max_file_bytes as usize + 1);
        let digest = store.put_bytes(&bytes, &FsLimits::DEFAULT).expect("put with generous limit");
        let mut sink = Vec::new();
        let error = store
            .copy_verified_to(&digest, &mut sink, &FsLimits::TINY)
            .expect_err("oversized blob must be refused before copying");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
        assert!(sink.is_empty());
        assert!(litter(&store).is_empty());
    }

    #[test]
    fn limits_are_enforced_on_capture_and_on_read() {
        let scratch = Scratch::new("limits");
        let store = open_store(&scratch);
        let tiny = FsLimits::TINY;
        let oversize = payload(tiny.max_file_bytes as usize + 1);

        assert_eq!(
            store.put_bytes(&oversize, &tiny).expect_err("put_bytes").code,
            FsErrorCode::LimitExceeded
        );
        // Exactly at the limit is allowed: the boundary is inclusive.
        let edge = payload(tiny.max_file_bytes as usize);
        let edge_digest = store.put_bytes(&edge, &tiny).expect("put at the limit");
        assert!(store.has(&edge_digest));

        let source = scratch.join("too-big.bin");
        fs::write(&source, &oversize).expect("write source");
        assert_eq!(
            store.put_file(&source, &tiny).expect_err("put_file").code,
            FsErrorCode::LimitExceeded
        );
        assert!(litter(&store).is_empty(), "a refused capture must stage nothing");

        // Stored under a generous envelope, then read under a stingy one.
        let digest = store.put_bytes(&oversize, &FsLimits::DEFAULT).expect("put oversize");
        assert_eq!(
            store.get_bytes(&digest, &tiny).expect_err("get").code,
            FsErrorCode::LimitExceeded
        );
        assert_eq!(
            store.verify(&digest, &tiny).expect_err("verify").code,
            FsErrorCode::LimitExceeded
        );
        assert_eq!(
            store.restore_to(&digest, &scratch.join("out.bin"), &tiny).expect_err("restore").code,
            FsErrorCode::LimitExceeded
        );
        assert!(!scratch.join("out.bin").exists());
    }

    #[test]
    fn size_bytes_totals_every_stored_byte() {
        let scratch = Scratch::new("size");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        assert_eq!(store.size_bytes().expect("empty size"), 0);

        let mut expected = 0_u64;
        for len in [0_usize, 1, 4096, 40_000] {
            store.put_bytes(&payload(len), &limits).expect("put");
            expected += len as u64;
        }
        assert_eq!(store.size_bytes().expect("size"), expected);

        // A duplicate adds nothing, because it stored nothing.
        store.put_bytes(&payload(4096), &limits).expect("duplicate put");
        assert_eq!(store.size_bytes().expect("size after duplicate"), expected);
    }

    #[test]
    fn prune_keeps_the_keep_set_and_frees_the_rest() {
        let scratch = Scratch::new("prune");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;

        let keeper_bytes = payload(2048);
        let keeper = store.put_bytes(&keeper_bytes, &limits).expect("put keeper");
        let doomed_a = store.put_bytes(&payload(1000), &limits).expect("put a");
        let doomed_b = store.put_bytes(&payload(3000), &limits).expect("put b");
        // A digest in the keep-set that the store does not hold must not upset
        // the accounting.
        let absent = hash_bytes(b"referenced but never captured");

        let report = store.prune(&keep_set(&[&keeper, &absent]), &limits).expect("prune");
        assert_eq!(report.kept, 1);
        assert_eq!(report.removed, 2);
        assert_eq!(report.freed_bytes, 4000);
        assert!(report.corrupt.is_empty());

        assert!(store.has(&keeper));
        assert!(!store.has(&doomed_a));
        assert!(!store.has(&doomed_b));
        assert_eq!(store.get_bytes(&keeper, &limits).expect("get keeper"), keeper_bytes);
        assert_eq!(store.size_bytes().expect("size"), 2048);

        // Re-running changes nothing: a collector has to be safe to repeat.
        let again = store.prune(&keep_set(&[&keeper]), &limits).expect("prune again");
        assert_eq!(again, PruneReport { removed: 0, freed_bytes: 0, kept: 1, corrupt: Vec::new() });
    }

    #[test]
    fn prune_removes_and_reports_a_corrupt_kept_blob() {
        let scratch = Scratch::new("prune-corrupt");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let good = store.put_bytes(b"intact", &limits).expect("put good");
        let rotten = store.put_bytes(&payload(64), &limits).expect("put rotten");

        let tampered = b"not what the name says";
        fs::write(blob_file(&store, &rotten), tampered).expect("corrupt blob");

        let report = store.prune(&keep_set(&[&good, &rotten]), &limits).expect("prune");
        assert_eq!(report.corrupt, vec![rotten.clone()]);
        assert_eq!(report.kept, 1);
        assert_eq!(report.removed, 1);
        assert_eq!(report.freed_bytes, tampered.len() as u64);
        assert!(!store.has(&rotten), "a corrupt pre-image must not be left to fail a rollback");
        assert!(store.has(&good));
    }

    #[test]
    fn prune_refuses_before_deleting_when_the_walk_budget_is_too_small() {
        let scratch = Scratch::new("prune-walk");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        for index in 0..80_usize {
            store.put_bytes(format!("entry-{index}").as_bytes(), &limits).expect("put");
        }
        let before = store.size_bytes().expect("size");
        assert!(before > 0);

        let error =
            store.prune(&BTreeSet::new(), &FsLimits::TINY).expect_err("walk budget must refuse");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
        assert_eq!(
            store.size_bytes().expect("size after refusal"),
            before,
            "a refused prune must not have deleted anything"
        );
    }

    #[test]
    fn prune_reports_serialize_as_camel_case() {
        let report =
            PruneReport { removed: 2, freed_bytes: 4096, kept: 1, corrupt: vec!["ab".into()] };
        let json = serde_json::to_string(&report).expect("serialize");
        assert!(json.contains("\"freedBytes\":4096"), "unexpected shape: {json}");
        let back: PruneReport = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, report);
    }

    #[test]
    fn a_capture_killed_before_the_rename_leaves_no_visible_blob() {
        let scratch = Scratch::new("crash");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let bytes = payload(8192);
        let digest = hash_bytes(&bytes);

        // What a kill mid-capture leaves: a staged file in the destination
        // shard, written and fsynced, whose rename never ran.
        let shard = store.root().join(&digest[..2]);
        fs::create_dir_all(&shard).expect("create shard");
        let staged = shard.join(format!("{DEFAULT_TEMP_PREFIX}{}-999", std::process::id()));
        let mut file = fs::File::create(&staged).expect("stage");
        file.write_all(&bytes[..4096]).expect("partial write");
        file.sync_all().expect("fsync");
        drop(file);

        // Recoverable state: the digest is simply absent. A torn pre-image is
        // never mistaken for a complete one.
        assert!(staged.is_file());
        assert!(!store.has(&digest));
        assert_eq!(store.get_bytes(&digest, &limits).expect_err("get").code, FsErrorCode::NotFound);
        assert_eq!(store.size_bytes().expect("size"), 4096, "the orphan occupies real space");
        assert_eq!(litter(&store), vec![staged.clone()]);

        // Retrying the capture succeeds and is correct.
        assert_eq!(store.put_bytes(&bytes, &limits).expect("retry"), digest);
        assert_eq!(store.get_bytes(&digest, &limits).expect("get"), bytes);

        // And the orphan is collected without touching the blob beside it.
        let report = store.prune(&keep_set(&[&digest]), &limits).expect("prune");
        assert_eq!(report.removed, 1);
        assert_eq!(report.freed_bytes, 4096);
        assert_eq!(report.kept, 1);
        assert!(report.corrupt.is_empty());
        assert!(!staged.exists());
        assert!(store.has(&digest));
    }

    #[test]
    fn concurrent_puts_of_the_same_bytes_all_win() {
        let scratch = Scratch::new("concurrent");
        let store = open_store(&scratch);
        let limits = FsLimits::DEFAULT;
        let shared = payload(120_000);
        let expected = hash_bytes(&shared);

        let digests: Vec<String> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8_usize)
                .map(|index| {
                    let store = store.clone();
                    let shared = shared.clone();
                    scope.spawn(move || {
                        // Half the work races on identical content and half
                        // writes its own, so the dedupe path and the
                        // fresh-shard path both run under contention.
                        let unique = payload(1000 + index);
                        let mine = store.put_bytes(&unique, &limits).expect("unique put");
                        assert_eq!(mine, hash_bytes(&unique));
                        store.put_bytes(&shared, &limits).expect("shared put")
                    })
                })
                .collect();
            handles.into_iter().map(|handle| handle.join().expect("thread")).collect()
        });

        assert!(digests.iter().all(|digest| *digest == expected));
        assert_eq!(store.get_bytes(&expected, &limits).expect("get"), shared);
        assert!(store.verify(&expected, &limits).expect("verify"));
        assert!(litter(&store).is_empty());
    }

    #[test]
    fn open_refuses_a_file_root_and_reopens_an_existing_store() {
        let scratch = Scratch::new("open");
        let file_root = scratch.join("not-a-directory");
        fs::write(&file_root, b"occupied").expect("write file");
        let error = BlobStore::open(&file_root).expect_err("must refuse a file root");
        assert_eq!(error.code, FsErrorCode::WrongKind);
        assert_eq!(fs::read(&file_root).expect("read"), b"occupied");

        let root = scratch.join("store");
        let first = BlobStore::open(&root).expect("open");
        let digest = first.put_bytes(b"survives a reopen", &FsLimits::DEFAULT).expect("put");
        let second = BlobStore::open(&root).expect("reopen");
        assert_eq!(second.root(), root.as_path());
        assert!(second.has(&digest));
    }
}
#[cfg(test)]
#[path = "blobs_unread_tests.rs"]
mod unread_tests;

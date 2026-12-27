//! The transaction driver: the module that has to make the crate's promise
//! true rather than describe it.
//!
//! Everything else here is a component. [`crate::atomic`] makes one file
//! replacement all-or-nothing, [`crate::blobs`] remembers what a file used to
//! be, [`crate::journal`] writes intent down before the act, [`crate::lock`]
//! keeps a second process out. None of that is a guarantee about a *set* of
//! files. This module is where the eleven-file edit either survives the kill
//! after the seventh file or does not.
//!
//! # The sequence, and why its order is the guarantee
//!
//! 1. **Validate.** Op count, payload budget, path syntax, conflicts. Nothing
//!    is created — not the state directory, not the lock — so a plan that was
//!    never going to be accepted leaves no trace that it was tried.
//! 2. **Lock.** One writer per root. Two interleaved intent streams in one
//!    journal is a journal recovery cannot read.
//! 3. **Begin, synced.** After this record the transaction is discoverable;
//!    before it there is nothing to discover.
//! 4. **Prepare.** Preconditions for *every* operation are checked first, as a
//!    block, against the live filesystem. Only then are pre-images captured,
//!    `Undo` records synced, and replacement content staged. That split is the
//!    reason a stale-baseline refusal on operation four leaves operations one
//!    through three untouched: at the moment of the refusal nothing has been
//!    captured or staged.
//!
//!    Prepare makes **no visible change at all** — not even an empty parent
//!    directory. A write into a directory that does not exist yet has its
//!    chain journalled here and created during commit, and its content staged
//!    during commit too, because a temp file needs a directory to be a sibling
//!    of. That costs a later disk-full discovery and buys the invariant
//!    [`crate::recovery`] classifies against: a transaction with no `Applied`
//!    record cannot have changed anything, so a crash in prepare is swept as
//!    never-started rather than leaving directories nobody will remove.
//! 5. **Commit.** The visible changes, in plan order, each followed by an
//!    `Applied` record, then a synced `Commit`. The mutation happens *before*
//!    its `Applied` record on purpose — a change that landed but was not
//!    recorded is rolled back by recovery from its pre-image, whereas a record
//!    written before the change would claim work that never happened.
//!
//!    Before the first of them a synced marker, [`COMMIT_STARTED_FILE_NAME`],
//!    goes into the staging directory. Without it a crash between the first
//!    mutation and its `Applied` record reads as "never started", and the only
//!    copy of what that operation replaced is collected.
//! 6. **Rollback on any failure.** Every path that was reached is put back from
//!    its pre-image, and only then is `Rollback` journalled: the record says the
//!    restore finished, so a crash in the middle of it is an open transaction
//!    that recovery undoes from the same pre-images. A restore that itself
//!    fails is never swallowed: it becomes
//!    [`FsErrorCode::RecoveryImpossible`] naming the paths, and an `Abandoned`
//!    record so the next process finds the same conclusion.
//!
//! # Durability, and the gap Windows leaves open
//!
//! Every durable write here is somebody else's, on purpose: content goes
//! through [`crate::atomic`], which fsyncs the staged file before the rename
//! that publishes it, and every journal record is fsynced by
//! [`crate::journal::Journal::append`] before that call returns. A second copy
//! of that discipline living in this module is a second copy that can drift.
//!
//! What is **not** covered is the directory entry the rename creates. On POSIX
//! that is closed by fsyncing the containing directory, which `atomic` does. On
//! Windows `std` cannot open a directory as a `File` at all, and the call that
//! would flush it is behind `unsafe`, which this crate forbids itself. So on
//! Windows a power cut can lose a completed rename whose content was already on
//! the platter.
//!
//! That gap is survivable and it is why the ordering above is what it is. The
//! lost rename can only make an operation look like it never happened — never
//! like it half happened — and an operation that did not happen is exactly what
//! a transaction with no durable `Commit` record is rolled back to. A power cut
//! after the `Commit` record is durable leaves a transaction recovery rolls
//! *forward*, re-driving the renames from the staged pre-images. Neither branch
//! needs the directory entry to have survived.
//!
//! # Where the staged bytes live, and why not in the staging directory
//!
//! `state_dir/staging/<id>/` is the transaction's scratch area. It is
//! deliberately **empty at rest** and holds nothing but the commit marker while
//! a commit runs. Replacement content is staged next to its
//! own destination, never here, because `rename` is atomic only within a
//! filesystem and `state_dir` is routinely on another volume — an installed
//! Codevalanche writes state under `%LOCALAPPDATA%` while the workspace sits on a
//! second drive. Staging there and renaming across would silently degrade the
//! one operation this crate cannot afford to have degrade into a copy.
//!
//! # What a rolled-back move does and does not restore
//!
//! A `Move` is undone by the inverse rename, not by re-copying. That is the
//! only affordable answer for a directory: capturing a pre-image of every file
//! under a folder in order to rename the folder would make renaming a source
//! tree cost as much as copying it. The honest consequence is stated in
//! [`Transaction::rollback`] — a *directory* move interrupted by a process
//! crash is reported as unrecoverable by a later recovery pass rather than
//! guessed at, with the data intact at the destination.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use crate::atomic::{
    remove_file_idempotent, sync_dir, write_atomic, AtomicWrite, AtomicWriteOptions,
};
use crate::blobs::BlobStore;
use crate::error::{FsError, FsErrorCode, FsResult};
use crate::journal::{Journal, JournalRecord};
use crate::limits::FsLimits;
use crate::lock::{self, LockGuard};
use crate::meta::{
    digest_hex, hash_bytes, hash_file, system_time_to_millis, FileKind, FileMeta, StreamingSha256,
};
use crate::ops::{
    CustodiedPathExpectation, FileOp, OpOutcome, Precondition, TransactionId, TransactionPlan,
};
use crate::paths::{self, SafeRelPath};

// The on-disk layout is taken from `recovery` rather than restated here. A
// writer and a reader that each carry their own copy of "the journal lives in
// `journal/`" is a pair that can drift apart silently: every test on both sides
// keeps passing while recovery quietly looks in a directory nothing writes to,
// and the failure only surfaces on the one morning it is needed.
use crate::recovery::introduced::Places;
use crate::recovery::{
    BLOB_DIR_NAME, COMMIT_STARTED_FILE_NAME, JOURNAL_DIR_NAME, LOCK_FILE_NAME, STAGING_DIR_NAME,
};

mod apply;
mod fs_helpers;
mod state;
mod validate;

use apply::*;
use fs_helpers::*;
pub use state::*;
pub use validate::*;

/// Copy chunk for staging a `Copy` operation. Matches the buffer the blob store
/// and the file hasher use, so one pass over a file costs the same everywhere.
const COPY_BUFFER_BYTES: usize = 128 * 1024;

/// A transaction in flight.
///
/// Not `Clone` and not `Sync`: two owners of one transaction is two callers
/// racing to publish the same staged files, which is the failure the whole
/// module exists to remove.
#[derive(Debug)]
pub struct Transaction {
    context: TransactionContext,
    plan: TransactionPlan,
    state: TransactionState,
    /// `None` once released. Dropping the guard releases the root lock, so a
    /// panic between prepare and commit cannot fence the root off.
    lock: Option<LockGuard>,
    journal: Journal,
    blobs: BlobStore,
    staging: PathBuf,
    started_ms: i64,
    prepared: Vec<Prepared>,
    outcomes: Vec<OpOutcome>,
    undo_blobs: BTreeMap<String, String>,
    /// Operations commit reached, in the order it reached them. An index lands
    /// here *before* the mutation runs, so an operation that fails halfway
    /// through — a move that removed its destination and then could not
    /// rename — is still rolled back. The cost of being early is that a
    /// rollback may restore a path that turned out to be a no-op, which rewrites
    /// identical bytes; the cost of being late is losing a half-finished
    /// operation entirely.
    applied_indices: Vec<usize>,
    /// Bytes of pre-image captured so far, charged against the transaction
    /// budget: a recursive delete of a large tree is a large write even though
    /// the plan that asked for it carries no payload at all.
    captured_bytes: u64,
    custodied_armed: bool,
    /// What commit may put in place, and where.
    introduced: Places,
    /// The record that ends this transaction could not be written.
    unrecorded: bool,
    #[cfg(test)]
    fail_before_op: Option<usize>,
    #[cfg(test)]
    boundary_observer: Option<fn(&str)>,
}

impl Transaction {
    /// Validates the plan, takes the root lock, and records intent.
    ///
    /// Validation runs before anything is created so that a refused plan leaves
    /// the disk exactly as it found it — no state directory, no lock file, no
    /// journal. A caller retrying with a corrected plan should not have to
    /// clean up after the version that was refused.
    pub fn begin(
        context: TransactionContext,
        plan: TransactionPlan,
        now_ms: i64,
    ) -> FsResult<Self> {
        validate_plan(&plan, &context.limits)?;
        check_roots_agree(&context.root, &plan.root)?;
        check_state_dir_is_untouched(&context, &plan)?;

        fs::create_dir_all(&context.state_dir).map_err(|error| {
            FsError::from_io(
                &error,
                Some(&context.state_dir),
                "could not create the transaction state directory",
            )
        })?;

        let lock = lock::acquire(
            &context.state_dir.join(LOCK_FILE_NAME),
            &format!("transaction {}", plan.id),
            now_ms,
            &context.limits,
        )?;

        let mut journal =
            Journal::open(&context.state_dir.join(JOURNAL_DIR_NAME), &context.limits)?;
        let blobs = BlobStore::open(&context.state_dir.join(BLOB_DIR_NAME))?;
        let staging = context.state_dir.join(STAGING_DIR_NAME).join(plan.id.as_str());
        open_staging(&staging)?;

        journal.append(&JournalRecord::Begin {
            id: plan.id.clone(),
            root: context.root.clone(),
            summary: plan.summary.clone(),
            op_count: plan.ops.len(),
            at_ms: now_ms,
        })?;

        let ops = plan.ops.len();
        Ok(Self {
            context,
            plan,
            state: TransactionState::Open,
            lock: Some(lock),
            journal,
            blobs,
            staging,
            started_ms: now_ms,
            prepared: Vec::with_capacity(ops),
            outcomes: Vec::with_capacity(ops),
            undo_blobs: BTreeMap::new(),
            applied_indices: Vec::new(),
            captured_bytes: 0,
            custodied_armed: false,
            introduced: Places::default(),
            unrecorded: false,
            #[cfg(test)]
            fail_before_op: None,
            #[cfg(test)]
            boundary_observer: None,
        })
    }

    pub fn state(&self) -> TransactionState {
        self.state
    }

    pub fn id(&self) -> &TransactionId {
        &self.plan.id
    }

    /// Checks every precondition, captures every pre-image, and stages every
    /// replacement — without publishing anything.
    ///
    /// The two sub-phases are not an implementation detail. Preconditions are
    /// checked for all operations first, so the answer to "what does the disk
    /// look like after a stale-baseline refusal?" is "exactly what it looked
    /// like before". Capturing and staging only start once every operation has
    /// agreed the world is as the caller believed.
    pub fn prepare(&mut self, now_ms: i64) -> FsResult<()> {
        self.require_state(TransactionState::Open, "prepare")?;
        match self.prepare_inner(now_ms) {
            Ok(()) => {
                self.state = TransactionState::Prepared;
                Ok(())
            }
            Err(error) => {
                // Nothing was published, so there is nothing to restore — only
                // staged temp files to discard.
                let _ = self.journal.append(&JournalRecord::Rollback {
                    id: self.plan.id.clone(),
                    reason: format!("prepare refused: {error}"),
                    at_ms: now_ms,
                });
                self.discard_staged();
                self.finish(TransactionState::Failed);
                Err(error)
            }
        }
    }

    /// Publishes every change, in plan order, and records the commit.
    ///
    /// A failure at any point rolls the whole transaction back and returns a
    /// receipt whose state is `RolledBack` — that is a result, not an error,
    /// because something did happen and the caller needs the record of it. The
    /// error return is reserved for the case where the rollback *itself* could
    /// not put a file back, which is the only outcome that needs a human.
    pub fn commit(&mut self, now_ms: i64) -> FsResult<TransactionReceipt> {
        self.require_state(TransactionState::Prepared, "commit")?;
        match self.commit_inner(now_ms) {
            Ok(()) => {
                self.finish(TransactionState::Committed);
                Ok(self.receipt(now_ms))
            }
            Err(error) => {
                let reason = error.to_string();
                self.roll_back(&reason, now_ms)
            }
        }
    }

    /// Durably arms every caller-custodied operation before the first external
    /// syscall. Recovery therefore knows the exact allowed states even for an
    /// operation later in the plan when an earlier boundary crashes.
    pub fn arm_custodied(&mut self, now_ms: i64) -> FsResult<()> {
        self.require_state(TransactionState::Prepared, "arm custodied operations")?;
        if self.custodied_armed {
            return Err(FsError::transaction_state("custodied operations are already armed"));
        }
        for (index, operation) in self.plan.ops.iter().enumerate() {
            let slot = outcome_slot(operation);
            let relative = self.prepared[index]
                .resolved
                .get(slot)
                .ok_or_else(|| FsError::transaction_state("custodied outcome path is missing"))?;
            self.journal.append(&JournalRecord::Applied {
                id: self.plan.id.clone(),
                index,
                outcome: OpOutcome::CustodyArmed {
                    path: relative.as_path().to_path_buf(),
                    expectations: custody_expectations(operation, &self.prepared[index])?,
                },
                at_ms: now_ms,
            })?;
        }
        self.custodied_armed = true;
        Ok(())
    }

    /// Applies one armed operation through a caller-owned handle executor.
    pub fn apply_custodied(
        &mut self,
        index: usize,
        _now_ms: i64,
        executor: impl FnOnce(&FileOp) -> FsResult<()>,
    ) -> FsResult<FileMeta> {
        self.require_state(TransactionState::Prepared, "apply a custodied operation")?;
        if !self.custodied_armed {
            return Err(FsError::transaction_state(
                "custodied operations must be armed before the first effect",
            ));
        }
        if index != self.outcomes.len() || index >= self.plan.ops.len() {
            return Err(FsError::transaction_state(format!(
                "custodied operation {index} is out of order; next is {} of {}",
                self.outcomes.len(),
                self.plan.ops.len(),
            )));
        }
        self.applied_indices.push(index);
        let operation = self.plan.ops[index].clone();
        let slot = outcome_slot(&operation);
        let relative = self.prepared[index]
            .resolved
            .get(slot)
            .ok_or_else(|| FsError::transaction_state("custodied outcome path is missing"))?;
        if let Err(error) = executor(&operation) {
            self.refuse(index, &error);
            return Err(error);
        }
        let after = FileMeta::read(&paths::join_within(&self.context.root, relative))?;
        let outcome = OpOutcome::Applied {
            path: relative.as_path().to_path_buf(),
            after: after.clone(),
            undo_blob: self.prepared[index].outcome_blob.clone(),
        };
        self.outcomes.push(outcome);
        if let Some(observer) = &self.context.commit_observer {
            observer.reached(index);
        }
        Ok(after)
    }

    /// Durably commits a fully applied caller-custodied transaction.
    pub fn commit_custodied(&mut self, now_ms: i64) -> FsResult<TransactionReceipt> {
        self.require_state(TransactionState::Prepared, "commit custodied operations")?;
        if self.outcomes.len() != self.plan.ops.len() {
            return Err(FsError::transaction_state(format!(
                "only {} of {} custodied operations were applied",
                self.outcomes.len(),
                self.plan.ops.len(),
            )));
        }
        let applied = self.outcomes.iter().filter(|outcome| is_applied(outcome)).count();
        self.journal.append(&JournalRecord::Commit {
            id: self.plan.id.clone(),
            applied,
            at_ms: now_ms,
        })?;
        self.finish(TransactionState::Committed);
        Ok(self.receipt(now_ms))
    }

    /// Releases live resources without writing a false terminal record. The
    /// durable Begin/Undo/Applied prefix remains recoverable after handles drop.
    pub fn defer_custodied_recovery(&mut self) {
        if !self.state.is_terminal() {
            self.finish(TransactionState::Failed);
        }
    }

    /// Undoes everything this transaction has done and releases the root.
    ///
    /// Safe to call at any non-terminal point: before prepare there is nothing
    /// to undo, after prepare there are staged temp files to discard, and after
    /// a partial commit there are published changes to restore from their
    /// pre-images.
    ///
    /// **What a crash cannot undo.** A `Move` is reversed here by the inverse
    /// rename, which is exact and cheap. A recovery pass in a *later process*
    /// has only the journal, where a directory move appears as a `Directory`
    /// pre-image with no blob — because copying every file under a folder in
    /// order to rename the folder is a cost no product would pay. Such a
    /// transaction is reported as unrecoverable rather than guessed at; the
    /// data is intact at the destination and a human decides.
    pub fn rollback(&mut self, reason: &str, now_ms: i64) -> FsResult<TransactionReceipt> {
        if self.state.is_terminal() {
            return Err(FsError::transaction_state(format!(
                "cannot roll back a transaction that is already {}",
                self.state.as_str()
            )));
        }
        self.roll_back(reason, now_ms)
    }

    /// Makes `commit` fail immediately before the operation at `index`.
    ///
    /// The rollback path is the half of this module that only runs when
    /// something has already gone wrong, and manufacturing a real disk error at
    /// a chosen operation tests the operating system rather than this code. The
    /// hook exists so the rollback path is exercised deterministically on every
    /// run.
    #[cfg(test)]
    pub fn fail_commit_before_op(&mut self, index: usize) {
        self.fail_before_op = Some(index);
    }

    fn prepare_inner(&mut self, now_ms: i64) -> FsResult<()> {
        let root = self.context.root.clone();
        let limits = self.context.limits;

        let mut resolved: Vec<Vec<SafeRelPath>> = Vec::with_capacity(self.plan.ops.len());
        for op in &self.plan.ops {
            let mut per_op = Vec::with_capacity(2);
            for raw in op.touched_paths() {
                per_op.push(paths::validate_within(&root, raw)?);
            }
            resolved.push(per_op);
        }

        // Sub-phase A: every precondition, before anything is captured, staged,
        // or created.
        for (index, op) in self.plan.ops.iter().enumerate() {
            if let Some((precondition, slot)) = precondition_of(op) {
                let rel = &resolved[index][slot];
                check_precondition(&paths::join_within(&root, rel), rel, precondition, &limits)?;
            }
            if matches!(op, FileOp::CustodiedReplace { .. }) {
                for slot in [0_usize, 2] {
                    let rel = &resolved[index][slot];
                    check_precondition(
                        &paths::join_within(&root, rel),
                        rel,
                        &Precondition::Absent,
                        &limits,
                    )?;
                }
            }
        }

        // Sub-phase B: capture, journal, stage.
        for index in 0..self.plan.ops.len() {
            let (targets, subtree) = self.plan_undo(index, &resolved)?;

            let mut undo = Vec::with_capacity(targets.len());
            for rel in &targets {
                let target = self.capture(rel, now_ms)?;
                self.introduced.note(index, rel.as_path(), target.blob.as_deref());
                undo.push(target);
            }
            if matches!(self.plan.ops[index], FileOp::Move { .. }) {
                let (from, to) = (&resolved[index][0], &resolved[index][1]);
                self.introduced.note_move(index, from.as_path(), to.as_path());
            }

            let outcome_blob = undo_source_slot(&self.plan.ops[index])
                .map(|slot| &resolved[index][slot])
                .and_then(|rel| undo.iter().find(|target| target.rel == *rel))
                .and_then(|target| target.blob.clone());

            let staged = self.stage(index, &resolved)?;
            let undo_rename = match &self.plan.ops[index] {
                FileOp::Move { .. } => Some((
                    paths::join_within(&root, &resolved[index][1]),
                    paths::join_within(&root, &resolved[index][0]),
                )),
                _ => None,
            };

            self.prepared.push(Prepared {
                resolved: resolved[index].clone(),
                undo,
                subtree,
                staged,
                undo_rename,
                outcome_blob,
            });
        }
        Ok(())
    }

    /// Every path this operation will change, in capture order, plus the
    /// subtree listing a recursive delete needs at commit time.
    ///
    /// Deliberately wider than [`FileOp::undo_source`], which names only one
    /// path. A `Move` with `overwrite` destroys whatever was at the
    /// destination, and a transaction that captured the source but not the
    /// destination can put the file back where it came from while the file it
    /// landed on is gone for good.
    fn plan_undo(
        &self,
        index: usize,
        resolved: &[Vec<SafeRelPath>],
    ) -> FsResult<(Vec<SafeRelPath>, Vec<SafeRelPath>)> {
        let op = &self.plan.ops[index];
        let paths_for_op = &resolved[index];
        let mut targets: Vec<SafeRelPath> = Vec::new();
        let mut subtree: Vec<SafeRelPath> = Vec::new();

        match op {
            FileOp::WriteFile { create_parents, .. } => {
                // The chain this write will bring into existence is journalled
                // now and created at commit, exactly like `CreateDir`'s, so a
                // rollback removes the directories and prepare stays free of
                // any visible change.
                if *create_parents {
                    targets.extend(missing_ancestors(&self.context.root, &paths_for_op[0])?);
                }
                targets.push(paths_for_op[0].clone());
            }
            FileOp::DeleteFile { .. } | FileOp::SetPermissions { .. } => {
                targets.push(paths_for_op[0].clone());
            }
            FileOp::CreateDir { create_parents, .. } => {
                // The chain this operation will create is journalled now and
                // created at commit, so a rollback removes exactly the
                // directories the transaction brought into existence.
                if *create_parents {
                    targets.extend(missing_ancestors(&self.context.root, &paths_for_op[0])?);
                }
                targets.push(paths_for_op[0].clone());
            }
            FileOp::DeleteDir { recursive, .. } => {
                targets.push(paths_for_op[0].clone());
                if *recursive {
                    subtree =
                        walk_subtree(&self.context.root, &paths_for_op[0], &self.context.limits)?;
                    targets.extend(subtree.iter().cloned());
                }
            }
            FileOp::Move { .. } => {
                targets.push(paths_for_op[0].clone());
                targets.push(paths_for_op[1].clone());
            }
            FileOp::Copy { .. } => {
                targets.push(paths_for_op[1].clone());
            }
            FileOp::CustodiedReplace { .. } => {
                targets.push(paths_for_op[0].clone());
                targets.push(paths_for_op[1].clone());
                targets.push(paths_for_op[2].clone());
            }
        }
        Ok((targets, subtree))
    }

    /// Copies one path's pre-image into the blob store and syncs the `Undo`
    /// record that points at it.
    ///
    /// The record goes down before the operation runs, never after: a pre-image
    /// nobody recorded is a pre-image recovery cannot find.
    fn capture(&mut self, rel: &SafeRelPath, now_ms: i64) -> FsResult<UndoTarget> {
        let absolute = paths::join_within(&self.context.root, rel);
        let prior = FileMeta::read(&absolute)?;
        let blob =
            match prior.kind {
                FileKind::File => {
                    self.captured_bytes = self.captured_bytes.saturating_add(prior.size);
                    self.context.limits.check_transaction_bytes(self.captured_bytes)?;
                    Some(self.blobs.put_file(&absolute, &self.context.limits)?)
                }
                FileKind::Absent | FileKind::Directory => None,
                FileKind::Symlink => return Err(FsError::new(
                    FsErrorCode::UnexpectedLink,
                    "path is a symlink, junction, or reparse point; this kernel will not change \
                     what it cannot capture and put back",
                )
                .with_path(rel.as_str())),
                FileKind::Other => {
                    return Err(FsError::new(
                        FsErrorCode::WrongKind,
                        "path is a device, pipe, or socket, which has no pre-image to capture",
                    )
                    .with_path(rel.as_str()))
                }
            };

        self.journal.append(&JournalRecord::Undo {
            id: self.plan.id.clone(),
            path: rel.as_path().to_path_buf(),
            blob: blob.clone(),
            prior: prior.clone(),
            at_ms: now_ms,
        })?;
        if let Some(digest) = &blob {
            self.undo_blobs.insert(rel.as_str().to_owned(), digest.clone());
        }
        Ok(UndoTarget { rel: rel.clone(), absolute, prior, blob })
    }

    /// Writes the replacement bytes into a temp file beside their destination
    /// and leaves them there, fsynced, waiting for the rename.
    fn stage(
        &mut self,
        index: usize,
        resolved: &[Vec<SafeRelPath>],
    ) -> FsResult<Option<AtomicWrite>> {
        let root = self.context.root.as_path();
        let limits = &self.context.limits;
        match &self.plan.ops[index] {
            FileOp::WriteFile { content, create_parents, .. } => {
                let rel = &resolved[index][0];
                self.introduced.note(index, rel.as_path(), Some(&hash_bytes(content)));
                // A temp file needs a directory to be a sibling of. When the
                // chain is still missing, staging is deferred to commit rather
                // than the chain being created here — that is what keeps
                // prepare free of *any* visible change, which is the invariant
                // recovery leans on when it reads a crash with no `Applied`
                // record as never-started.
                if *create_parents && !missing_ancestors(root, rel)?.is_empty() {
                    return Ok(None);
                }
                let target = paths::join_within(root, rel);
                let mut writer = AtomicWrite::begin(&target, &staging_options(), limits)?;
                writer.write_all(content)?;
                Ok(Some(writer))
            }
            FileOp::Copy { .. } => {
                let source = paths::join_within(root, &resolved[index][0]);
                let target = paths::join_within(root, &resolved[index][1]);
                let source_meta = FileMeta::read(&source)?;
                match source_meta.kind {
                    FileKind::File => {}
                    FileKind::Absent => return Err(FsError::not_found(&source)),
                    other => {
                        return Err(FsError::new(
                            FsErrorCode::WrongKind,
                            format!("copy source is a {}, not a file", other.as_str()),
                        )
                        .with_path(&source))
                    }
                }
                limits.check_file_bytes(source_meta.size)?;

                let mut writer = AtomicWrite::begin(&target, &staging_options(), limits)?;
                let mut reader = fs::File::open(&source).map_err(|error| {
                    FsError::from_io(&error, Some(&source), "could not open the copy source")
                })?;
                let mut buffer = vec![0_u8; COPY_BUFFER_BYTES];
                let mut hasher = StreamingSha256::new();
                loop {
                    let read = reader.read(&mut buffer).map_err(|error| {
                        FsError::from_io(&error, Some(&source), "could not read the copy source")
                    })?;
                    if read == 0 {
                        break;
                    }
                    writer.write_all(&buffer[..read])?;
                    hasher.update(&buffer[..read]);
                }
                let digest = digest_hex(&hasher.finalize());
                self.introduced.note(index, resolved[index][1].as_path(), Some(&digest));
                Ok(Some(writer))
            }
            _ => Ok(None),
        }
    }

    /// Durably records that commit is about to change something, and what it may
    /// write.
    fn mark_commit_started(&self) -> FsResult<()> {
        let marker = self.staging.join(COMMIT_STARTED_FILE_NAME);
        let write = || -> std::io::Result<()> {
            let text = self.introduced.marker_text()?;
            let mut file = fs::File::create(&marker)?;
            file.write_all(text.as_bytes())?;
            file.sync_all()
        };
        write().map_err(|error| {
            FsError::from_io(&error, Some(&marker), "could not record that commit started")
        })?;
        sync_dir(&self.staging)
    }

    /// Names an instant a crash test can stop the process at.
    fn boundary(&self, _name: &str) {
        #[cfg(test)]
        if let Some(observer) = self.boundary_observer {
            observer(_name);
        }
    }

    fn commit_inner(&mut self, now_ms: i64) -> FsResult<()> {
        self.mark_commit_started()?;
        self.boundary("commit started");
        for index in 0..self.plan.ops.len() {
            #[cfg(test)]
            if self.fail_before_op == Some(index) {
                let error = FsError::new(
                    FsErrorCode::Io,
                    format!("injected failure before operation {index}"),
                );
                self.refuse(index, &error);
                return Err(error);
            }

            if let Err(error) = refuse_later_edits(&self.context.limits, &self.plan.ops, &self.prepared, index) {
                self.refuse(index, &error);
                return Err(error);
            }

            // Recorded before the mutation, not after: an operation that fails
            // halfway through has still changed something, and rollback has to
            // reach it.
            self.applied_indices.push(index);

            let staged = self.prepared[index].staged.take();
            let outcome =
                match apply_op(&self.context, &self.plan.ops[index], &self.prepared[index], staged)
                {
                    Ok(outcome) => outcome,
                    Err(error) => {
                        self.refuse(index, &error);
                        return Err(error);
                    }
                };

            self.boundary("operation published");
            self.journal.append(&JournalRecord::Applied {
                id: self.plan.id.clone(),
                index,
                outcome: outcome.clone(),
                at_ms: now_ms,
            })?;
            self.boundary("operation recorded");
            self.outcomes.push(outcome);
            // After the record is durable, so an observer that stops the world
            // here leaves behind exactly the state recovery is meant to find:
            // `index + 1` operations published and journalled, no `Commit`.
            if let Some(observer) = &self.context.commit_observer {
                observer.reached(index);
            }
        }

        let applied = self.outcomes.iter().filter(|outcome| is_applied(outcome)).count();
        self.journal.append(&JournalRecord::Commit {
            id: self.plan.id.clone(),
            applied,
            at_ms: now_ms,
        })?;
        Ok(())
    }

    /// Records the refusal that stopped the commit, naming the operation's own
    /// path rather than the transaction, so a receipt points at the file.
    fn refuse(&mut self, index: usize, error: &FsError) {
        let slot = outcome_slot(&self.plan.ops[index]);
        let path = self.prepared[index]
            .resolved
            .get(slot)
            .map(|rel| rel.as_path().to_path_buf())
            .unwrap_or_default();
        self.outcomes.push(OpOutcome::Refused {
            path,
            code: error.code,
            detail: error.detail.clone(),
        });
    }

    fn roll_back(&mut self, reason: &str, now_ms: i64) -> FsResult<TransactionReceipt> {
        self.discard_staged();
        self.boundary("rollback started");
        let mut unrecovered: Vec<String> = Vec::new();
        for index in self.applied_indices.clone().into_iter().rev() {
            self.roll_back_op(index, &mut unrecovered);
        }

        // The receipt must not report as `Applied` a change that no longer
        // exists. The journal keeps the full story; the receipt says what
        // survived, which is nothing.
        for outcome in &mut self.outcomes {
            if let OpOutcome::Applied { path, .. } = outcome {
                *outcome = OpOutcome::Refused {
                    path: path.clone(),
                    code: FsErrorCode::TransactionState,
                    detail: format!("applied, then undone: {reason}"),
                };
            }
        }

        if !unrecovered.is_empty() {
            let detail = format!(
                "rollback could not restore {} path(s): {}",
                unrecovered.len(),
                unrecovered.join("; ")
            );
            let recorded = self.journal.append(&JournalRecord::Abandoned {
                id: self.plan.id.clone(),
                detail: detail.clone(),
                at_ms: now_ms,
            });
            self.unrecorded = recorded.is_err();
            self.finish(TransactionState::Failed);
            return Err(FsError::new(FsErrorCode::RecoveryImpossible, detail));
        }

        // Only now: this record releases the pre-images, so it must never be
        // durable while a file still waits for its own. Failing to write it is
        // not fatal. The absent `Commit` record already tells a later recovery
        // to undo this transaction, and undoing from pre-images is idempotent.
        self.boundary("everything restored");
        let recorded = self.journal.append(&JournalRecord::Rollback {
            id: self.plan.id.clone(),
            reason: reason.to_owned(),
            at_ms: now_ms,
        });
        self.unrecorded = recorded.is_err();
        self.boundary("rollback recorded");

        self.finish(TransactionState::RolledBack);
        Ok(self.receipt(now_ms))
    }

    /// Puts one operation's paths back, preferring the inverse rename where the
    /// operation was a rename.
    ///
    /// The rename is tried first and only when the destination exists and the
    /// source does not, so a rollback racing something that recreated the
    /// source cannot clobber it. When it succeeds the source needs no further
    /// restoring; the destination still does, because an overwriting move
    /// destroyed whatever was there.
    fn roll_back_op(&self, index: usize, unrecovered: &mut Vec<String>) {
        let prepared = &self.prepared[index];
        let mut renamed_back: Option<&PathBuf> = None;
        if let Some((current, original)) = &prepared.undo_rename {
            let current_exists =
                FileMeta::read(current).map(|meta| meta.kind.exists()).unwrap_or(false);
            let original_absent =
                FileMeta::read(original).map(|meta| !meta.kind.exists()).unwrap_or(false);
            if current_exists && original_absent && fs::rename(current, original).is_ok() {
                renamed_back = Some(original);
                self.boundary("path renamed back");
            }
        }

        for target in prepared.undo.iter().rev() {
            if renamed_back == Some(&target.absolute) || holds_other_files(&self.plan.ops[index], target) {
                continue;
            }
            if let Err(error) = restore(&self.blobs, &self.context.limits, target) {
                unrecovered.push(format!("{} ({error})", target.rel.as_str()));
            }
            self.boundary("path restored");
        }
    }

    /// Throws away every staged replacement that never became visible.
    ///
    /// Runs before the per-operation undo, so a temp file cannot be what keeps
    /// a directory the rollback is trying to remove from being empty.
    fn discard_staged(&mut self) {
        for prepared in &mut self.prepared {
            if let Some(writer) = prepared.staged.take() {
                let _ = writer.abort();
            }
        }
    }

    /// Every terminal path funnels through here: staged temps discarded, the
    /// staging area removed, the root released.
    fn finish(&mut self, state: TransactionState) {
        self.state = state;
        self.discard_staged();
        // Without a durable last record the next start undoes this transaction
        // again, and only the marker tells it which bytes are a person's.
        if !self.unrecorded {
            let _ = remove_file_idempotent(&self.staging.join(COMMIT_STARTED_FILE_NAME));
        }
        let _ = remove_dir_if_empty(&self.staging);
        if let Some(guard) = self.lock.take() {
            // Swallowed on purpose: on a commit the bytes are already durable,
            // and failing a finished transaction because its lock file was odd
            // would report a data failure that did not happen.
            let _ = guard.release();
        }
    }

    fn receipt(&self, finished_ms: i64) -> TransactionReceipt {
        TransactionReceipt {
            id: self.plan.id.clone(),
            state: self.state,
            outcomes: self.outcomes.clone(),
            applied: self.outcomes.iter().filter(|outcome| is_applied(outcome)).count(),
            refused: self.outcomes.iter().filter(|outcome| outcome.is_refused()).count(),
            undo_blobs: self.undo_blobs.clone(),
            started_ms: self.started_ms,
            finished_ms,
            summary: self.plan.summary.clone(),
        }
    }

    fn require_state(&self, expected: TransactionState, action: &str) -> FsResult<()> {
        if self.state != expected {
            return Err(FsError::transaction_state(format!(
                "cannot {action} a transaction that is {}; it must be {}",
                self.state.as_str(),
                expected.as_str()
            )));
        }
        Ok(())
    }
}

impl Drop for Transaction {
    /// Marks an abandoned transaction and gives the root back.
    ///
    /// **`Abandoned` is a hint, not the guarantee.** A destructor cannot be
    /// relied on for I/O: a `kill -9` runs none, a power cut runs none, and a
    /// failure here has nobody to report to. The guarantee that recovery
    /// actually stands on is the *absence* of a `Commit` record, which is a
    /// fact about bytes already on the platter rather than about code that got
    /// a chance to run. This record only shortens the diagnosis when the
    /// process did survive long enough to write it.
    fn drop(&mut self) {
        if self.state.is_terminal() {
            return;
        }
        self.discard_staged();
        let at_ms = system_time_to_millis(SystemTime::now()).unwrap_or(self.started_ms);
        let _ = self.journal.append(&JournalRecord::Abandoned {
            id: self.plan.id.clone(),
            detail: format!("dropped while {}", self.state.as_str()),
            at_ms,
        });
        let _ = remove_dir_if_empty(&self.staging);
        // The root lock is released by `LockGuard`'s own destructor.
    }
}

/// Runs a plan start to finish.
///
/// The whole-transaction call, and the one almost every caller wants. A refusal
/// during prepare comes back as an `Err` rather than a receipt, because nothing
/// happened and a receipt describing nothing is a document a caller can mistake
/// for a result. Once commit starts, every outcome — including a rollback — is
/// a receipt.
pub fn execute(
    context: TransactionContext,
    plan: TransactionPlan,
    now_ms: i64,
) -> FsResult<TransactionReceipt> {
    let mut transaction = Transaction::begin(context, plan, now_ms)?;
    transaction.prepare(now_ms)?;
    transaction.commit(now_ms)
}

#[cfg(test)]
mod tests;

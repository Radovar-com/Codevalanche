//! Restart recovery: the question "did anything not finish?", asked once at
//! startup, answered from the journal, and never guessed at.
//!
//! Every other module in this crate exists so that this one can give a definite
//! answer. A torn write is impossible because [`crate::atomic`] renames; the
//! pre-images survive because [`crate::blobs`] stored them before the first
//! mutation; the record of intent precedes the act because [`crate::journal`]
//! fsyncs each record. All of that is machinery in service of one moment: the
//! next process starts, reads what the dead one left, and either finishes the
//! thought or undoes it.
//!
//! # The state directory
//!
//! Recovery is handed a `state_dir` and a `root`. The root is the user's tree.
//! The state directory is this crate's bookkeeping, laid out as:
//!
//! ```text
//! state_dir/
//!   journal/        CRC-framed segments (crate::journal)
//!   blobs/          content-addressed pre-images (crate::blobs)
//!   staging/<id>/   per-transaction scratch, one directory per transaction id
//!   root.lock       the cross-process lock for the whole root
//! ```
//!
//! One state directory belongs to exactly one root. The names are published as
//! constants rather than rebuilt by each caller, because a transaction writer
//! and a recovery pass that disagree about where the blobs live is a recovery
//! that reports "nothing to do" over a tree full of half-finished work.
//!
//! # Plan, then execute
//!
//! [`plan_recovery`] reads and classifies. It writes nothing — no directory
//! creation, no tail repair, no pruning — so an operator staring at a damaged
//! machine can see the verdicts before anything acts on them, and so a test can
//! assert a classification without a filesystem side effect to undo afterwards.
//! [`execute_recovery`] is the half that mutates, and it takes the lock first.
//!
//! The plan is advice, not authority. Execution re-reads the journal *under the
//! lock* and refuses any transaction whose classification has changed since the
//! plan was made. Without that check, a plan produced ten seconds ago could
//! roll back a transaction that committed nine seconds ago.
//!
//! # What recovery refuses to do
//!
//! It never rolls back from a pre-image it could not verify, never deletes a
//! directory tree standing where a single file used to be absent, and never
//! touches a transaction whose commit record is durable. Each of those refusals
//! turns into a [`FsErrorCode::RecoveryImpossible`] entry in the report, with
//! the path and digest named, and leaves the evidence — staging directory and
//! blobs both — on disk for a human. Papering over any of them writes wrong
//! bytes over a file the user still wants.
//!
//! # Durability, honestly
//!
//! Recovery makes two kinds of durable write and neither invents its own
//! discipline. A restored pre-image goes through [`crate::atomic`]: staged,
//! `fsync`ed, renamed. A rollback record goes through
//! [`crate::journal::Journal::append`], which `fsync`s before it returns, and
//! it is written only *after* every restore for that transaction succeeded — so
//! a crash inside recovery leaves the transaction still non-terminal and the
//! next start redoes it.
//!
//! The gap both of those inherit is the directory entry. `std` cannot open a
//! directory handle for `fsync` on Windows, and this crate forbids `unsafe`, so
//! the rename that publishes a restored file is not followed by a directory
//! sync there. A power cut in that window can lose the restore. It cannot
//! produce a *partial* one, and the missing rollback record means the next
//! start classifies the transaction as still needing rollback and restores it
//! again. Recovery is re-runnable precisely so that this gap costs a retry
//! rather than a corrupted tree.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::atomic::remove_file_idempotent;
use crate::blobs::BlobStore;
use crate::error::{FsError, FsErrorCode, FsResult};
use crate::journal::{self, Journal, JournalRecord, ReadReport};
use crate::limits::FsLimits;
use crate::lock;
use crate::meta::{FileKind, FileMeta};
use crate::ops::{OpOutcome, TransactionId};
use crate::paths::validate_within;

pub(crate) mod introduced;
pub(crate) mod replay;

/// Journal segment directory inside the state directory.
pub const JOURNAL_DIR_NAME: &str = "journal";

/// Blob store root inside the state directory.
pub const BLOB_DIR_NAME: &str = "blobs";

/// Parent of the per-transaction staging directories.
pub const STAGING_DIR_NAME: &str = "staging";

/// Present in a transaction's staging directory from just before its first
/// visible change until the transaction is over.
///
/// An `Applied` record follows its change, so the journal alone cannot tell a
/// commit that died inside its first operation from one that never began.
pub const COMMIT_STARTED_FILE_NAME: &str = "commit-started";

/// The lock file that fences the whole root.
pub const LOCK_FILE_NAME: &str = "root.lock";

/// Recorded as the lock holder's label while recovery runs.
///
/// A second process that trips over this lock reports it verbatim, so the user
/// is told "recovery is running" rather than "busy".
const RECOVERY_LOCK_LABEL: &str = "codevalanche-fs-journal recovery";

/// What recovery concluded about one transaction.
///
/// Five answers and no sixth. The set is closed because every additional
/// shading — "probably complete", "mostly rolled back" — is a place where the
/// caller has to make a judgement call the journal already answered, and a
/// caller making that call after a crash is a caller guessing about the user's
/// files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "verdict", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TransactionVerdict {
    /// The commit record is durable. Roll forward: the files are already right,
    /// and the pre-images are free to collect.
    Complete { id: TransactionId, applied: usize, committed_at_ms: i64 },
    /// Intent was recorded and no operation ever ran. Nothing visible changed,
    /// so there is nothing to undo — only scratch to sweep.
    ///
    /// This verdict rests on an invariant the *writer* has to keep: every
    /// pre-image is captured before the first mutation, and
    /// [`COMMIT_STARTED_FILE_NAME`] is durable before it too. A transaction
    /// with neither the marker nor an `Applied` record cannot have renamed
    /// anything into place.
    NeverStarted { id: TransactionId },
    /// A rollback record is durable. Somebody already undid this, and doing it
    /// again would restore pre-images over whatever has happened since.
    RolledBackAlready { id: TransactionId },
    /// In flight when the process died. `undo` is in the order it must be
    /// replayed — reverse of the order the pre-images were captured.
    NeedsRollback { id: TransactionId, undo: Vec<UndoEntry> },
    /// Recovery can neither finish nor undo this without risking user data.
    /// `reason` names the path and digest involved, because the human who reads
    /// it has to decide what to do with the file.
    Impossible { id: TransactionId, reason: String },
}

impl TransactionVerdict {
    fn id(&self) -> &TransactionId {
        match self {
            Self::Complete { id, .. }
            | Self::NeverStarted { id }
            | Self::RolledBackAlready { id }
            | Self::NeedsRollback { id, .. }
            | Self::Impossible { id, .. } => id,
        }
    }
}

/// One step of an undo: the path, the pre-image that goes back into it, and
/// what was there before.
///
/// `blob` being `None` is not "no information" — it is the recorded fact that
/// there was nothing to copy, and combined with `prior.kind` it is what lets
/// rollback tell "the transaction created this file, delete it" apart from
/// "the transaction rewrote this file, restore it". Collapsing the two into an
/// empty write is how an undo turns into data creation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoEntry {
    pub path: PathBuf,
    pub blob: Option<String>,
    pub prior: crate::meta::FileMeta,
    /// Empty for ordinary transactions. Custodied operations record every
    /// exact current state recovery is allowed to overwrite.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_current_sha256: Vec<Option<String>>,
}

/// The classification of every transaction the journal knows about, plus what
/// reading the journal cost in damage.
///
/// `journal_truncated` on its own is unremarkable: an interrupted final write
/// is the normal shape of a power loss. `corrupt_records` above zero is not —
/// it means records went missing from the *middle* of the log, which is why
/// every non-terminal verdict downgrades to [`TransactionVerdict::Impossible`]
/// when it is set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPlan {
    pub verdicts: Vec<TransactionVerdict>,
    pub journal_truncated: bool,
    pub corrupt_records: usize,
}

/// What executing a plan actually did.
///
/// `left_alone` is as load-bearing as `rolled_back`: an operator reading a
/// recovery report needs to see that the completed transactions were
/// recognized and skipped, not merely that nothing blew up.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryReport {
    /// Transactions recovery closed with a rollback record this run.
    pub rolled_back: Vec<TransactionId>,
    /// Transactions already terminal on arrival: committed, or rolled back by
    /// an earlier pass.
    pub left_alone: Vec<TransactionId>,
    /// Committed transactions, including the durable commit timestamp. This
    /// lets product authorities finish metadata publication after a crash
    /// without inferring completion from the current file tree.
    pub completed: Vec<CompletedTransaction>,
    /// Transactions recovery refused to touch, and why. Their staging
    /// directories and pre-images are deliberately still on disk.
    pub failed: Vec<(TransactionId, crate::error::FsError)>,
    /// Staging entries deleted: settled transactions, plus orphans left by a
    /// crash before the begin record reached the platter.
    pub staging_removed: usize,
    /// Pre-images the collector reclaimed.
    pub blobs_pruned: usize,
    /// Bytes returned to the filesystem by both sweeps.
    pub freed_bytes: u64,
}

/// A committed transaction recovery verified directly from the journal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletedTransaction {
    pub id: TransactionId,
    pub committed_at_ms: i64,
}

impl RecoveryReport {
    /// True when recovery found nothing to do and nothing to refuse.
    ///
    /// `left_alone` is excluded on purpose. A machine with a hundred committed
    /// transactions in its journal is a healthy machine, and a cleanliness
    /// check that went red on history would be red forever. What must be empty
    /// is work and failure — which is also exactly what makes this the
    /// assertion an idempotence test wants on a second run.
    pub fn is_clean(&self) -> bool {
        self.rolled_back.is_empty()
            && self.failed.is_empty()
            && self.staging_removed == 0
            && self.blobs_pruned == 0
    }
}

/// Reads the journal and the blob store and classifies every transaction,
/// changing nothing.
///
/// Pure analysis, and the purity is the feature. An operator on a damaged
/// machine can run this, read the verdicts, and decide whether to let recovery
/// proceed — a diagnostic that repaired the thing it was diagnosing would
/// destroy the evidence it was called to produce. It also means a test can
/// assert a classification without a filesystem side effect to unwind, and that
/// a plan can be produced by a process that does not hold the lock.
///
/// This is the expensive part of startup: every pre-image a rollback might need
/// is re-hashed here. That is not optional. A rollback that discovers a corrupt
/// blob halfway through has already written wrong bytes over one of the user's
/// files, and no report written afterwards can take them back.
///
/// A missing state directory, a missing journal directory, and an empty journal
/// all produce an empty plan. An *unreadable* one is an error — "nothing to
/// recover" is the one answer that must never come out of a failed read.
pub fn plan_recovery(state_dir: &Path, limits: &FsLimits) -> FsResult<RecoveryPlan> {
    let survey = survey(state_dir, limits)?;
    Ok(RecoveryPlan {
        verdicts: survey.verdicts,
        journal_truncated: survey.truncated_tail,
        corrupt_records: survey.corrupt_records,
    })
}

/// Reads the durable verdict for one exact transaction without mutating state.
/// Callers use this to distinguish a committed lost response from an
/// in-flight transaction that must be recovered before fresh admission.
pub fn transaction_verdict(
    state_dir: &Path,
    id: &TransactionId,
    limits: &FsLimits,
) -> FsResult<Option<TransactionVerdict>> {
    Ok(plan_recovery(state_dir, limits)?.verdicts.into_iter().find(|verdict| verdict.id() == id))
}

/// Takes the root lock, re-verifies the plan against the journal, applies it,
/// and sweeps.
///
/// # Why the lock is not forced
///
/// A busy lock means another process is alive and driving transactions against
/// this root right now. Recovery run beside it would roll back the pre-images
/// of a transaction that is still mid-flight — reverting operations that are
/// about to be committed, while the live process continues writing on top of
/// the reverted state. The result is a tree that matches neither the before nor
/// the after, produced by the very routine that exists to prevent exactly that.
/// So [`FsErrorCode::LockBusy`] propagates and recovery does not run. The
/// caller's correct response is to tell the user to close the other window, not
/// to retry harder.
///
/// A lock whose holder is provably gone is a different thing and is reclaimed
/// by [`crate::lock::acquire`] under its own staleness rules — refusing that
/// case would make recovery unable to run after precisely the crash it exists
/// for.
///
/// # Why the plan is re-checked
///
/// The plan was made without the lock, so between planning and this call a live
/// process may have committed the very transaction the plan wants undone. Every
/// verdict is compared against a fresh read taken under the lock, and any that
/// no longer matches is refused into `failed` instead of executed. The plan
/// describes the intent; the journal under the lock is the authority.
///
/// # Ordering
///
/// Undo entries are applied in the order the plan lists them, which is reverse
/// application order. A transaction's rollback record is written only after
/// every one of its entries succeeded — a partial rollback stays in flight so
/// the next start retries it, rather than being marked done with half the tree
/// restored.
pub fn execute_recovery(
    root: &Path,
    state_dir: &Path,
    plan: &RecoveryPlan,
    now_ms: i64,
    limits: &FsLimits,
) -> FsResult<RecoveryReport> {
    fs::create_dir_all(state_dir).map_err(|error| {
        FsError::from_io(&error, Some(state_dir), "could not create the state directory")
    })?;
    let guard =
        lock::acquire(&state_dir.join(LOCK_FILE_NAME), RECOVERY_LOCK_LABEL, now_ms, limits)?;
    let outcome = execute_locked(root, state_dir, plan, now_ms, limits);
    // Released explicitly rather than by `Drop` so a lock file that cannot be
    // removed is reported instead of silently fencing off the next start. The
    // body's error wins when both fail: it describes the user's data, the
    // release failure describes housekeeping.
    let released = guard.release();
    let report = outcome?;
    released?;
    Ok(report)
}

/// Plans and executes in one call: the entry point the product uses at startup.
///
/// Idempotent by construction. Everything recovery does leaves a durable mark
/// that changes the next classification — a rollback record turns
/// [`TransactionVerdict::NeedsRollback`] into
/// [`TransactionVerdict::RolledBackAlready`], a swept staging directory is gone
/// the next time it is looked for — so a second call in a row reports
/// [`RecoveryReport::is_clean`].
pub fn recover(
    root: &Path,
    state_dir: &Path,
    now_ms: i64,
    limits: &FsLimits,
) -> FsResult<RecoveryReport> {
    let plan = plan_recovery(state_dir, limits)?;
    execute_recovery(root, state_dir, &plan, now_ms, limits)
}

/// One read of the journal, classified, plus the digest index the collector
/// needs.
///
/// `digests` holds an entry for **every** transaction id the journal mentions,
/// including the ones whose verdict carries no undo list. That is what lets the
/// blob sweep keep the pre-images of an
/// [`TransactionVerdict::Impossible`] transaction — those digests appear in no
/// verdict, and collecting them would destroy the only evidence a human has.
struct Survey {
    verdicts: Vec<TransactionVerdict>,
    digests: BTreeMap<TransactionId, BTreeSet<String>>,
    reached: BTreeMap<TransactionId, usize>,
    /// Pre-images the sweep keeps although their transaction is closed.
    kept: BTreeSet<String>,
    truncated_tail: bool,
    corrupt_records: usize,
}

enum Terminal {
    Commit { applied: usize, committed_at_ms: i64 },
    Rollback,
    Abandoned(String),
}

impl Terminal {
    fn label(&self) -> &'static str {
        match self {
            Self::Commit { .. } => "commit",
            Self::Rollback => "rollback",
            Self::Abandoned(_) => "abandoned",
        }
    }
}

/// Why recovery closes a transaction that noted no operation. One written
/// before [`COMMIT_STARTED_FILE_NAME`] existed may have replaced a file and
/// stopped before saying so, and nobody can tell: the next starts know by this
/// reason that its pre-images stay until the journal drops it.
const UNNOTED: &str = "recovery closed a transaction that never applied an operation";

/// Everything one transaction's records add up to.
#[derive(Default)]
struct Facts {
    begins: usize,
    applied: usize,
    /// The first operation without a record: the last that may have begun.
    reached: usize,
    undos: Vec<UndoEntry>,
    custody_expectations: BTreeMap<PathBuf, Vec<Option<String>>>,
    digests: BTreeSet<String>,
    terminal: Option<Terminal>,
    /// An earlier transaction under this id was closed before this one began.
    reused: bool,
    /// Pre-images of every use of this id that ended in a rollback record.
    rolled_back: BTreeSet<String>,
    /// Pre-images of every use of this id that recovery closed as [`UNNOTED`].
    unnoted: BTreeSet<String>,
    /// The first structural impossibility found. First, not last: later records
    /// are already suspect once the sequence has broken, and reporting the
    /// earliest break points the operator at where the log went wrong.
    violation: Option<String>,
}

impl Facts {
    fn note(&mut self, violation: String) {
        if self.violation.is_none() {
            self.violation = Some(violation);
        }
    }
}

fn survey(state_dir: &Path, limits: &FsLimits) -> FsResult<Survey> {
    let read = read_journal(state_dir, limits)?;
    let facts = collect_facts(&read.records);
    let store = existing_blob_store(state_dir)?;

    let mut verdicts = Vec::with_capacity(facts.len());
    let mut digests = BTreeMap::new();
    let mut reached = BTreeMap::new();
    let mut kept = BTreeSet::new();
    for (id, fact) in facts {
        let started = fact.applied > 0 || introduced::commit_started(state_dir, &id)?;
        let verdict = classify(&id, &fact, started, store.as_ref(), read.corrupt_records, limits);
        // Up to 1.1.90.4 nothing was marked before the first file was replaced,
        // so what such a transaction captured may be the only copy of the old
        // content.
        if matches!(verdict, TransactionVerdict::NeverStarted { .. }) {
            kept.extend(fact.undos.into_iter().filter_map(|undo| undo.blob));
        }
        verdicts.push(verdict);
        kept.extend(fact.unnoted);
        // Up to 1.1.90 a rollback record preceded the restore, so an old one does
        // not prove it finished. Under a reused id nothing later says so either.
        if fact.reused {
            kept.extend(fact.rolled_back);
        }
        reached.insert(id.clone(), fact.reached);
        digests.insert(id, fact.digests);
    }

    Ok(Survey {
        verdicts,
        digests,
        reached,
        kept,
        truncated_tail: read.truncated_tail,
        corrupt_records: read.corrupt_records,
    })
}

/// Groups records by transaction, in file order, flagging every sequence that
/// two readers could interpret differently.
///
/// File order is the only order trusted here. `at_ms` is evidence for a human,
/// never an ordering key — a clock that stepped backwards mid-transaction must
/// not be able to move a commit record in front of the operations it commits.
///
/// 1.1.90 gave one id to every write of a turn, or of an instant. Each of them
/// began after the one before it was committed or rolled back, so they are
/// separate transactions and the last one speaks for the id; [`classify`]
/// refuses it when that one is still open.
fn collect_facts(records: &[JournalRecord]) -> BTreeMap<TransactionId, Facts> {
    let mut facts: BTreeMap<TransactionId, Facts> = BTreeMap::new();
    for record in records {
        let entry = facts.entry(record.id().clone()).or_default();

        if matches!(record, JournalRecord::Begin { .. })
            && matches!(entry.terminal, Some(Terminal::Commit { .. } | Terminal::Rollback))
            && entry.violation.is_none()
        {
            *entry = Facts {
                digests: std::mem::take(&mut entry.digests),
                rolled_back: std::mem::take(&mut entry.rolled_back),
                unnoted: std::mem::take(&mut entry.unnoted),
                reused: true,
                ..Facts::default()
            };
        }

        if let Some(terminal) = &entry.terminal {
            let label = terminal.label();
            entry.note(format!(
                "a `{}` record follows the `{label}` record that closed this transaction",
                record.label()
            ));
        } else if entry.begins == 0 && !matches!(record, JournalRecord::Begin { .. }) {
            entry.note(format!("a `{}` record precedes the `begin` record", record.label()));
        }

        match record {
            JournalRecord::Begin { .. } => {
                if entry.begins > 0 {
                    entry.note("two `begin` records share one transaction id".to_owned());
                }
                entry.begins += 1;
            }
            JournalRecord::Undo { path, blob, prior, .. } => {
                if let Some(digest) = blob {
                    entry.digests.insert(digest.clone());
                }
                entry.undos.push(UndoEntry {
                    path: path.clone(),
                    blob: blob.clone(),
                    prior: prior.clone(),
                    allowed_current_sha256: Vec::new(),
                });
            }
            JournalRecord::Applied { index, outcome, .. } => {
                entry.applied += 1;
                if let OpOutcome::CustodyArmed { expectations, .. } = outcome {
                    for expectation in expectations {
                        entry
                            .custody_expectations
                            .insert(expectation.path.clone(), expectation.allowed_sha256.clone());
                    }
                } else {
                    entry.reached = index + 1;
                }
            }
            JournalRecord::Commit { applied, at_ms, .. } => {
                entry.terminal =
                    Some(Terminal::Commit { applied: *applied, committed_at_ms: *at_ms });
            }
            JournalRecord::Rollback { reason, .. } => {
                let closed = if reason == UNNOTED { &mut entry.unnoted } else { &mut entry.rolled_back };
                closed.extend(entry.undos.iter().filter_map(|undo| undo.blob.clone()));
                entry.terminal = Some(Terminal::Rollback);
            }
            JournalRecord::Abandoned { detail, .. } => {
                entry.terminal = Some(Terminal::Abandoned(detail.clone()));
            }
        }
    }
    facts
}

/// Turns one transaction's facts into the single verdict recovery will act on.
///
/// The order of the tests is the safety argument. Structural damage outranks
/// everything, because a log that contradicts itself cannot be reasoned from.
/// A durable terminal record outranks the operation counts, because a commit
/// that reached the platter is the strongest fact in the system. Only then does
/// "did anything run?" get asked, and only then are the pre-images verified.
fn classify(
    id: &TransactionId,
    facts: &Facts,
    started: bool,
    store: Option<&BlobStore>,
    corrupt_records: usize,
    limits: &FsLimits,
) -> TransactionVerdict {
    let impossible = |reason: String| TransactionVerdict::Impossible { id: id.clone(), reason };

    if let Some(violation) = &facts.violation {
        return impossible(format!("the journal contradicts itself: {violation}"));
    }
    match &facts.terminal {
        Some(Terminal::Commit { applied, committed_at_ms }) => {
            return TransactionVerdict::Complete {
                id: id.clone(),
                applied: *applied,
                committed_at_ms: *committed_at_ms,
            }
        }
        Some(Terminal::Rollback) => {
            return TransactionVerdict::RolledBackAlready { id: id.clone() }
        }
        // An abandoned transaction was already looked at by a recovery pass
        // that refused it. Re-deriving `Impossible` every start keeps it in
        // every report until a human resolves it, and — because nothing is
        // written for an impossible verdict — keeps recovery idempotent.
        Some(Terminal::Abandoned(detail)) => {
            return impossible(format!(
                "an earlier recovery pass abandoned this transaction: {detail}"
            ))
        }
        // Which files the open transaction and the closed ones before it share
        // is not known here, so nothing is undone on the strength of the id.
        None if facts.reused => {
            return impossible(
                "this transaction id was used again and the last use never closed".to_owned(),
            )
        }
        None => {}
    }

    // Records lost from the middle of the log could include the commit record
    // of this very transaction. Undoing on that evidence would destroy
    // completed work, so damage anywhere in the log freezes every transaction
    // that has not already produced a terminal record.
    if corrupt_records > 0 {
        return impossible(format!(
            "{corrupt_records} journal record(s) failed verification mid-log, so this \
             transaction's record set may be missing its commit; rolling back on an \
             incomplete log would destroy finished work"
        ));
    }

    // Neither an operation record nor the marker that precedes the first
    // mutation: the executor never got past capturing pre-images.
    if !started {
        return TransactionVerdict::NeverStarted { id: id.clone() };
    }

    for entry in &facts.undos {
        if let Err(reason) = check_undo(entry, store, limits) {
            return impossible(reason);
        }
    }

    TransactionVerdict::NeedsRollback {
        id: id.clone(),
        undo: facts
            .undos
            .iter()
            .rev()
            .cloned()
            .map(|mut entry| {
                entry.allowed_current_sha256 =
                    facts.custody_expectations.get(&entry.path).cloned().unwrap_or_default();
                entry
            })
            .collect(),
    }
}

/// What one undo entry means, decided from the recorded pre-image alone.
enum UndoShape<'a> {
    /// Prior content is in the store; put those exact bytes back.
    Restore(&'a str),
    /// Nothing was there before; the path must end up absent again.
    Delete,
    /// A directory was there and its content was never in question — only the
    /// permission bits an operation could have changed.
    DirectoryPermissions,
}

/// The single reading of `(blob, prior.kind)`, shared by classification and
/// execution.
///
/// One function rather than two matching arms in two places, because the two
/// drifting apart is how a case the planner called safe reaches an executor
/// that does something else with it.
fn undo_shape(entry: &UndoEntry) -> Result<UndoShape<'_>, String> {
    match (entry.blob.as_deref(), entry.prior.kind) {
        (Some(digest), FileKind::File) => Ok(UndoShape::Restore(digest)),
        (Some(digest), other) => Err(format!(
            "the record stores pre-image blob {digest} for `{}`, whose prior state was a {}; \
             a non-file cannot be restored from bytes",
            entry.path.display(),
            other.as_str()
        )),
        (None, FileKind::Absent) => Ok(UndoShape::Delete),
        (None, FileKind::Directory) => Ok(UndoShape::DirectoryPermissions),
        (None, FileKind::File) => Err(format!(
            "`{}` held a file before the transaction touched it and no pre-image was captured; \
             its content cannot be restored",
            entry.path.display()
        )),
        (None, other) => Err(format!(
            "`{}` was a {} before the transaction touched it, and this kernel cannot recreate one",
            entry.path.display(),
            other.as_str()
        )),
    }
}

/// Confirms the pre-image this entry needs exists and still hashes to its name.
///
/// The blob is fully re-read here. A `has`-style existence check would let a
/// single flipped bit reach [`crate::blobs::BlobStore::restore_to`], which
/// aborts before publishing — but only after the rollback has already committed
/// to undoing this transaction, leaving the earlier entries restored and this
/// one not.
fn check_undo(
    entry: &UndoEntry,
    store: Option<&BlobStore>,
    limits: &FsLimits,
) -> Result<(), String> {
    let digest = match undo_shape(entry)? {
        UndoShape::Restore(digest) => digest,
        UndoShape::Delete | UndoShape::DirectoryPermissions => return Ok(()),
    };
    let path = entry.path.display();
    let Some(store) = store else {
        return Err(format!(
            "the pre-image for `{path}` (blob {digest}) is unavailable: there is no blob store"
        ));
    };
    match store.verify(digest, limits) {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!(
            "the pre-image for `{path}` (blob {digest}) no longer hashes to its own digest; \
             restoring it would write corrupted bytes over the user's file"
        )),
        Err(error) if error.code == FsErrorCode::NotFound => Err(format!(
            "the pre-image for `{path}` (blob {digest}) is not in the store, so the original \
             content of that file exists nowhere"
        )),
        Err(error) => Err(format!(
            "the pre-image for `{path}` (blob {digest}) could not be verified: {error}"
        )),
    }
}

/// The mutating half, with the lock held.
fn execute_locked(
    root: &Path,
    state_dir: &Path,
    plan: &RecoveryPlan,
    now_ms: i64,
    limits: &FsLimits,
) -> FsResult<RecoveryReport> {
    let fresh = survey(state_dir, limits)?;
    let current: BTreeMap<&TransactionId, &TransactionVerdict> =
        fresh.verdicts.iter().map(|verdict| (verdict.id(), verdict)).collect();
    // While part of the journal cannot be read nothing is undone, and the only
    // record that names a pre-image may be the unreadable one. Without a store
    // the collector deletes nothing.
    let store = if fresh.corrupt_records == 0 { existing_blob_store(state_dir)? } else { None };

    let mut report = RecoveryReport::default();
    let mut journal: Option<Journal> = None;
    // Settled: the transaction is finished and its scratch may go. Retained:
    // something still needs its evidence, so nothing of it is collected.
    let mut settled: BTreeSet<TransactionId> = BTreeSet::new();
    let mut retained: BTreeSet<TransactionId> = BTreeSet::new();
    let mut seen: BTreeSet<TransactionId> = BTreeSet::new();

    for verdict in &plan.verdicts {
        let id = verdict.id();
        if !seen.insert(id.clone()) {
            report.failed.push((
                id.clone(),
                FsError::new(
                    FsErrorCode::RecoveryImpossible,
                    "the plan lists this transaction twice; a verdict must be acted on once",
                ),
            ));
            retained.insert(id.clone());
            continue;
        }
        if current.get(id) != Some(&verdict) {
            report.failed.push((
                id.clone(),
                FsError::new(
                    FsErrorCode::RecoveryImpossible,
                    "the journal changed between planning and execution; discard this plan \
                     and re-plan before acting",
                ),
            ));
            retained.insert(id.clone());
            continue;
        }

        match verdict {
            TransactionVerdict::Complete { committed_at_ms, .. } => {
                report.left_alone.push(id.clone());
                report.completed.push(CompletedTransaction {
                    id: id.clone(),
                    committed_at_ms: *committed_at_ms,
                });
                settled.insert(id.clone());
            }
            TransactionVerdict::RolledBackAlready { .. } => {
                report.left_alone.push(id.clone());
                settled.insert(id.clone());
            }
            TransactionVerdict::Impossible { reason, .. } => {
                report.failed.push((
                    id.clone(),
                    FsError::new(FsErrorCode::RecoveryImpossible, reason.clone()),
                ));
                retained.insert(id.clone());
            }
            TransactionVerdict::NeverStarted { .. } => {
                let record = JournalRecord::Rollback {
                    id: id.clone(),
                    reason: UNNOTED.to_owned(),
                    at_ms: now_ms,
                };
                open_journal(&mut journal, state_dir, limits)?.append(&record)?;
                report.rolled_back.push(id.clone());
                settled.insert(id.clone());
            }
            TransactionVerdict::NeedsRollback { undo, .. } => {
                let undo = (undo.as_slice(), fresh.reached.get(id).copied().unwrap_or(0));
                match introduced::roll_back(root, state_dir, id, undo, store.as_ref(), limits) {
                    Ok(kept) => {
                        let record = JournalRecord::Rollback {
                            id: id.clone(),
                            reason: format!(
                                "recovery restored {} pre-image(s) after an unfinished \
                                 transaction and left {kept} path(s) as they were",
                                undo.0.len() - kept
                            ),
                            at_ms: now_ms,
                        };
                        open_journal(&mut journal, state_dir, limits)?.append(&record)?;
                        report.rolled_back.push(id.clone());
                        settled.insert(id.clone());
                    }
                    Err(error) => {
                        // No rollback record, so the next start retries it.
                        report.failed.push((id.clone(), error));
                        retained.insert(id.clone());
                    }
                }
            }
        }
    }

    // One that appeared after planning keeps everything it might need.
    for id in fresh.digests.keys() {
        if !settled.contains(id) {
            retained.insert(id.clone());
        }
    }

    sweep_staging(state_dir, &retained, limits, &mut report)?;
    prune_blobs(store.as_ref(), &fresh.digests, fresh.kept, &retained, limits, &mut report)?;
    Ok(report)
}

/// Puts one path back the way the journal says it was.
///
/// The path is re-validated against the root here rather than trusted from the
/// record. A journal is a file on disk: an edited or corrupted `Undo` record
/// carrying `../../` or an absolute path would otherwise turn recovery into an
/// arbitrary-write primitive that runs at startup, before any policy layer is
/// awake.
fn apply_undo(
    root: &Path,
    entry: &UndoEntry,
    store: Option<&BlobStore>,
    limits: &FsLimits,
) -> FsResult<()> {
    let relative = validate_within(root, &entry.path)?;
    if relative.as_str().is_empty() {
        return Err(FsError::invalid_path(
            &entry.path,
            "an undo entry names the transaction root itself, which no operation can have replaced",
        ));
    }
    let filesystem = crate::capability::WorkspaceFs::open(root)?;
    let target = replay::checked_path(root, &entry.path)?;

    if !entry.allowed_current_sha256.is_empty() {
        let current = filesystem
            .metadata(&target)?
            .map(|metadata| crate::capability::file_meta(&metadata))
            .unwrap_or(FileMeta::ABSENT);
        let observed = match current.kind {
            FileKind::Absent => None,
            FileKind::File => Some(filesystem.hash_file(&target, limits)?),
            other => {
                return Err(FsError::new(
                    FsErrorCode::RecoveryImpossible,
                    format!(
                        "custodied recovery expected a file or absence, found a {}",
                        other.as_str()
                    ),
                )
                .with_path(&target))
            }
        };
        if !entry.allowed_current_sha256.contains(&observed) {
            return Err(FsError::new(
                FsErrorCode::RecoveryImpossible,
                format!(
                    "custodied recovery refuses foreign current bytes at `{}`",
                    entry.path.display()
                ),
            )
            .with_path(&target));
        }
    }

    let shape = undo_shape(entry).map_err(|reason| {
        FsError::new(FsErrorCode::RecoveryImpossible, reason).with_path(&entry.path)
    })?;
    match shape {
        UndoShape::Restore(digest) => {
            let store = store.ok_or_else(|| {
                FsError::new(
                    FsErrorCode::RecoveryImpossible,
                    format!("blob {digest} is needed to undo this path but there is no blob store"),
                )
                .with_path(&target)
            })?;
            replay::restore_file(
                &filesystem,
                store,
                digest,
                &target,
                &entry.prior,
                None,
                limits,
                None,
            )?;
        }
        UndoShape::Delete => {
            let current = filesystem
                .metadata(&target)?
                .map(|metadata| crate::capability::file_meta(&metadata))
                .unwrap_or(FileMeta::ABSENT);
            match current.kind {
                FileKind::Absent => {}
                // A record saying "nothing was here" is not permission to
                // delete a directory tree that is here now, so only an empty
                // directory goes and `remove_dir` refuses the rest. That is the
                // whole difference between an undo and a data loss.
                FileKind::File | FileKind::Directory => {
                    replay::delete_exact(&filesystem, &target)?;
                }
                other => {
                    return Err(FsError::new(
                        FsErrorCode::WrongKind,
                        format!(
                            "nothing was at this path before the transaction, but a {} is there \
                             now; recovery will not delete it",
                            other.as_str()
                        ),
                    )
                    .with_path(&target))
                }
            }
        }
        UndoShape::DirectoryPermissions => {
            let current = filesystem
                .metadata(&target)?
                .map(|metadata| crate::capability::file_meta(&metadata))
                .unwrap_or(FileMeta::ABSENT);
            if current.kind == FileKind::Absent {
                // Its files have undo entries of their own.
                replay::create_dir_with_permissions(
                    &filesystem,
                    &target,
                    &entry.prior,
                    None,
                    crate::atomic::DEFAULT_TEMP_PREFIX,
                )?;
                return Ok(());
            }
            if current.kind != FileKind::Directory {
                return Err(FsError::new(
                    FsErrorCode::WrongKind,
                    format!(
                        "a directory was here before the transaction and a {} is here now; \
                         recovery cannot recreate the directory it did not capture",
                        current.kind.as_str()
                    ),
                )
                .with_path(&target));
            }
            replay::restore_permissions(&filesystem, &target, &entry.prior, None)?;
        }
    }
    Ok(())
}

/// Deletes the staging directories of settled transactions and the orphans left
/// by a crash before the begin record.
///
/// An orphan is a staging directory whose id the journal has never heard of. It
/// can only have come from a process that created its scratch and died before
/// its intent reached the platter — the record ordering guarantees there is
/// nothing to undo, because nothing could have been mutated before the begin
/// record was durable.
///
/// A failure here aborts with the report unbuilt, which loses the summary but
/// never the recovery: every rollback record was already synced before this
/// runs, so a re-run reclassifies those transactions as
/// [`TransactionVerdict::RolledBackAlready`] and retries the sweep.
fn sweep_staging(
    state_dir: &Path,
    retained: &BTreeSet<TransactionId>,
    limits: &FsLimits,
    report: &mut RecoveryReport,
) -> FsResult<()> {
    let staging = state_dir.join(STAGING_DIR_NAME);
    match fs::metadata(&staging) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(FsError::new(FsErrorCode::WrongKind, "the staging path is not a directory")
                .with_path(&staging))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(FsError::from_io(&error, Some(&staging), "could not stat the staging area"))
        }
    }

    let entries = fs::read_dir(&staging).map_err(|error| {
        FsError::from_io(&error, Some(&staging), "could not list the staging area")
    })?;
    let mut visited = 0_usize;
    for entry in entries {
        let entry = entry.map_err(|error| {
            FsError::from_io(&error, Some(&staging), "could not read a staging entry")
        })?;
        visited += 1;
        if visited > limits.max_walk_entries {
            return Err(FsError::limit_exceeded(format!(
                "the staging area holds more than {} entries; raise maxWalkEntries to sweep it",
                limits.max_walk_entries
            )));
        }
        // Survival requires a name that is a legal transaction id *and* a live
        // claim on it. Everything else — a settled transaction's scratch, an
        // orphan, a name this crate never wrote — goes.
        let keep = entry
            .file_name()
            .to_str()
            .and_then(TransactionId::parse)
            .is_some_and(|id| retained.contains(&id));
        if keep {
            continue;
        }
        report.freed_bytes =
            report.freed_bytes.saturating_add(remove_tree_bounded(&entry.path(), limits)?);
        report.staging_removed += 1;
    }
    Ok(())
}

/// Collects every pre-image no retained transaction still needs.
///
/// Safe to run only because the root lock is held: a live transaction's
/// pre-images are referenced by nothing this process can see, and collecting
/// them beside a running writer would delete the undo data of work in flight.
fn prune_blobs(
    store: Option<&BlobStore>,
    known: &BTreeMap<TransactionId, BTreeSet<String>>,
    mut keep: BTreeSet<String>,
    retained: &BTreeSet<TransactionId>,
    limits: &FsLimits,
    report: &mut RecoveryReport,
) -> FsResult<()> {
    let Some(store) = store else { return Ok(()) };
    for id in retained {
        if let Some(digests) = known.get(id) {
            keep.extend(digests.iter().cloned());
        }
    }
    let pruned = store.prune(&keep, limits)?;
    report.blobs_pruned += pruned.removed;
    report.freed_bytes = report.freed_bytes.saturating_add(pruned.freed_bytes);
    Ok(())
}

/// Removes a directory tree with an explicit stack, returning the bytes freed.
///
/// Explicit rather than recursive because the depth is chosen by whatever is on
/// disk, and a startup path whose stack depth is attacker-controlled is a
/// startup path that can be made to crash before the product ever runs.
/// Symlinks and junctions are removed as links and never descended into — a
/// junction planted in the staging area would otherwise redirect this sweep
/// into the user's tree.
fn remove_tree_bounded(root: &Path, limits: &FsLimits) -> FsResult<u64> {
    let meta = FileMeta::read(root)?;
    match meta.kind {
        FileKind::Absent => return Ok(0),
        FileKind::Directory => {}
        _ => {
            let size = meta.size;
            remove_link_or_file(root)?;
            return Ok(size);
        }
    }

    let mut freed = 0_u64;
    let mut visited = 0_usize;
    // (path, depth, children already queued)
    let mut stack: Vec<(PathBuf, usize, bool)> = vec![(root.to_path_buf(), 0, false)];
    while let Some((path, depth, expanded)) = stack.pop() {
        if expanded {
            match fs::remove_dir(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(FsError::from_io(
                        &error,
                        Some(&path),
                        "could not remove a staging directory",
                    ))
                }
            }
            continue;
        }
        limits.check_depth(depth)?;
        let entries = fs::read_dir(&path).map_err(|error| {
            FsError::from_io(&error, Some(&path), "could not list a staging directory")
        })?;
        stack.push((path.clone(), depth, true));
        for entry in entries {
            let entry = entry.map_err(|error| {
                FsError::from_io(&error, Some(&path), "could not read a staging entry")
            })?;
            visited += 1;
            if visited > limits.max_walk_entries {
                return Err(FsError::limit_exceeded(format!(
                    "a staging tree holds more than {} entries; raise maxWalkEntries to sweep it",
                    limits.max_walk_entries
                )));
            }
            // `file_type` from a directory entry does not follow links, so a
            // symlinked directory lands in the else branch and is unlinked
            // rather than walked.
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if is_dir {
                stack.push((entry.path(), depth + 1, false));
            } else {
                freed = freed.saturating_add(entry.metadata().map_or(0, |meta| meta.len()));
                remove_link_or_file(&entry.path())?;
            }
        }
    }
    Ok(freed)
}

/// Unlinks a file, or a link of either flavour.
///
/// A Windows directory symlink and a junction are directories to `remove_dir`
/// and not files to `remove_file`, so the second attempt is what keeps one
/// planted link from making a staging directory permanently unremovable.
fn remove_link_or_file(path: &Path) -> FsResult<()> {
    match remove_file_idempotent(path) {
        Ok(_) => Ok(()),
        Err(error) => match fs::remove_dir(path) {
            Ok(()) => Ok(()),
            Err(second) if second.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(error),
        },
    }
}

/// Reads the journal directory, tolerating its absence but never its
/// unreadability.
fn read_journal(state_dir: &Path, limits: &FsLimits) -> FsResult<ReadReport> {
    let dir = state_dir.join(JOURNAL_DIR_NAME);
    match fs::metadata(&dir) {
        Ok(meta) if meta.is_dir() => journal::read_dir(&dir, limits),
        Ok(_) => Err(FsError::new(FsErrorCode::WrongKind, "the journal path is not a directory")
            .with_path(&dir)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ReadReport::default()),
        Err(error) => {
            Err(FsError::from_io(&error, Some(&dir), "could not stat the journal directory"))
        }
    }
}

/// Opens the blob store only if it already exists.
///
/// [`BlobStore::open`] creates its root, which is a mutation, and
/// [`plan_recovery`] promises not to make any. `fs::metadata` follows links on
/// purpose, matching the store's own tolerance for a relocated AppData that is
/// a junction on Windows.
fn existing_blob_store(state_dir: &Path) -> FsResult<Option<BlobStore>> {
    let root = state_dir.join(BLOB_DIR_NAME);
    match fs::metadata(&root) {
        Ok(meta) if meta.is_dir() => BlobStore::open(&root).map(Some),
        Ok(_) => {
            Err(FsError::new(FsErrorCode::WrongKind, "the blob store path is not a directory")
                .with_path(&root))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(FsError::from_io(&error, Some(&root), "could not stat the blob store")),
    }
}

/// Opens the journal for appending on first need.
///
/// Lazy because a start with nothing to close should leave the state directory
/// exactly as it found it, and [`Journal::open`] both creates a segment file
/// and truncates a torn tail.
fn open_journal<'a>(
    slot: &'a mut Option<Journal>,
    state_dir: &Path,
    limits: &FsLimits,
) -> FsResult<&'a mut Journal> {
    if slot.is_none() {
        *slot = Some(Journal::open(&state_dir.join(JOURNAL_DIR_NAME), limits)?);
    }
    Ok(slot.as_mut().expect("journal was just opened"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::atomic::{write_atomic, AtomicWriteOptions};
    use crate::meta::hash_bytes;
    use crate::ops::OpOutcome;
    use std::io::Write as _;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};

    mod record_order;

    static SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[cfg(unix)]
    #[test]
    fn recovery_refuses_a_symlink_parent_without_touching_the_external_file() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new("link-parent");
        let target = scratch.file("nested/file", b"before");
        let prior = FileMeta::read(&target).unwrap();
        let store = BlobStore::open(&scratch.state().join(BLOB_DIR_NAME)).unwrap();
        let digest = store.put_file(&target, &limits()).unwrap();
        let external = scratch.path.join("external");
        fs::create_dir(&external).unwrap();
        fs::write(external.join("file"), b"human external bytes").unwrap();
        fs::remove_dir_all(scratch.root().join("nested")).unwrap();
        symlink(&external, scratch.root().join("nested")).unwrap();
        let entry = UndoEntry {
            path: "nested/file".into(),
            blob: Some(digest),
            prior,
            allowed_current_sha256: Vec::new(),
        };
        let result = apply_undo(&scratch.root(), &entry, Some(&store), &limits());
        assert!(result.is_err(), "recovery followed a symbolic-link parent");
        assert_eq!(fs::read(external.join("file")).unwrap(), b"human external bytes");
    }

    /// A temp tree that removes itself even when the test panics, so a failing
    /// run leaves nothing for the next one to trip over.
    struct Scratch {
        path: PathBuf,
    }

    impl Scratch {
        fn new(test: &str) -> Self {
            let unique = SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir()
                .join(format!("codevalanche-fs-recovery-{test}-{}-{unique}", process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(path.join("root")).expect("create root");
            fs::create_dir_all(path.join("state")).expect("create state");
            Self { path }
        }

        fn root(&self) -> PathBuf {
            self.path.join("root")
        }

        fn state(&self) -> PathBuf {
            self.path.join("state")
        }

        fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
            let path = self.root().join(name);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(&path, bytes).expect("write file");
            path
        }

        fn journal(&self, records: &[JournalRecord], limits: &FsLimits) {
            let mut journal =
                Journal::open(&self.state().join(JOURNAL_DIR_NAME), limits).expect("open journal");
            for record in records {
                journal.append(record).expect("append");
            }
        }

        fn put_blob(&self, bytes: &[u8], limits: &FsLimits) -> String {
            BlobStore::open(&self.state().join(BLOB_DIR_NAME))
                .expect("open store")
                .put_bytes(bytes, limits)
                .expect("put")
        }

        fn staging(&self, id: &str) -> PathBuf {
            let path = self.state().join(STAGING_DIR_NAME).join(id);
            fs::create_dir_all(&path).expect("create staging");
            fs::write(path.join("scratch.tmp"), b"leftovers").expect("write scratch");
            path
        }

        /// Every path under the state directory, relative and sorted: the
        /// snapshot a purity assertion compares.
        fn state_listing(&self) -> Vec<String> {
            let mut found = Vec::new();
            let mut stack = vec![self.state()];
            while let Some(dir) = stack.pop() {
                let Ok(entries) = fs::read_dir(&dir) else { continue };
                for entry in entries.flatten() {
                    let path = entry.path();
                    found.push(
                        path.strip_prefix(&self.path)
                            .unwrap_or(&path)
                            .to_string_lossy()
                            .replace('\\', "/"),
                    );
                    if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                        stack.push(path);
                    }
                }
            }
            found.sort();
            found
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn id(raw: &str) -> TransactionId {
        TransactionId::parse(raw).expect("valid id")
    }

    fn limits() -> FsLimits {
        // A short wait so the busy-lock test does not sit for ten seconds, and
        // a long staleness window so no test can accidentally reclaim a lock a
        // sibling test is holding.
        FsLimits { lock_wait_ms: 120, lock_stale_ms: 600_000, ..FsLimits::DEFAULT }
    }

    fn begin(raw: &str, root: &Path, ops: usize) -> JournalRecord {
        JournalRecord::Begin {
            id: id(raw),
            root: root.to_path_buf(),
            summary: "test transaction".to_owned(),
            op_count: ops,
            at_ms: 1_000,
        }
    }

    fn undo(raw: &str, path: &str, blob: Option<&str>, prior: FileMeta) -> JournalRecord {
        JournalRecord::Undo {
            id: id(raw),
            path: PathBuf::from(path),
            blob: blob.map(str::to_owned),
            prior,
            at_ms: 1_001,
        }
    }

    fn applied(raw: &str, index: usize, path: &str) -> JournalRecord {
        JournalRecord::Applied {
            id: id(raw),
            index,
            outcome: OpOutcome::Applied {
                path: PathBuf::from(path),
                after: FileMeta::ABSENT,
                undo_blob: None,
            },
            at_ms: 1_002,
        }
    }

    fn commit(raw: &str, applied: usize) -> JournalRecord {
        JournalRecord::Commit { id: id(raw), applied, at_ms: 1_003 }
    }

    fn rollback(raw: &str) -> JournalRecord {
        JournalRecord::Rollback { id: id(raw), reason: "test".to_owned(), at_ms: 1_003 }
    }

    fn file_meta(size: u64) -> FileMeta {
        FileMeta {
            kind: FileKind::File,
            size,
            modified_ms: Some(1_000),
            read_only: false,
            executable: false,
        }
    }

    fn verdict_for<'a>(plan: &'a RecoveryPlan, raw: &str) -> &'a TransactionVerdict {
        let wanted = id(raw);
        plan.verdicts
            .iter()
            .find(|verdict| verdict.id() == &wanted)
            .unwrap_or_else(|| panic!("no verdict for {raw} in {:?}", plan.verdicts))
    }

    #[test]
    fn an_untouched_state_directory_plans_nothing() {
        let scratch = Scratch::new("empty");
        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert!(plan.verdicts.is_empty());
        assert!(!plan.journal_truncated);
        assert_eq!(plan.corrupt_records, 0);

        // And a state directory that does not exist at all is the same answer,
        // not an error: the first ever start has nothing to recover.
        let missing = scratch.state().join("never-created");
        let plan = plan_recovery(&missing, &limits()).expect("plan");
        assert!(plan.verdicts.is_empty());
    }

    #[test]
    fn planning_writes_nothing_at_all() {
        let scratch = Scratch::new("purity");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );
        scratch.staging("tx1");
        scratch.file("a.txt", b"after");

        let before = scratch.state_listing();
        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        let after = scratch.state_listing();

        assert_eq!(before, after, "plan_recovery mutated the state directory");
        assert!(matches!(verdict_for(&plan, "tx1"), TransactionVerdict::NeedsRollback { .. }));
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"after");
    }

    #[test]
    fn a_committed_transaction_is_complete_and_its_files_are_untouched() {
        let scratch = Scratch::new("complete");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
                commit("tx1", 1),
            ],
            &limits(),
        );
        scratch.staging("tx1");
        scratch.file("a.txt", b"after");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert_eq!(
            verdict_for(&plan, "tx1"),
            &TransactionVerdict::Complete { id: id("tx1"), applied: 1, committed_at_ms: 1_003 }
        );

        let report = execute_recovery(&scratch.root(), &scratch.state(), &plan, 5_000, &limits())
            .expect("execute");
        assert_eq!(report.left_alone, vec![id("tx1")]);
        assert_eq!(
            report.completed,
            vec![CompletedTransaction { id: id("tx1"), committed_at_ms: 1_003 }]
        );
        assert!(report.rolled_back.is_empty());
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"after");
        assert_eq!(report.staging_removed, 1, "a settled transaction's scratch goes");
        assert_eq!(report.blobs_pruned, 1, "a committed pre-image is collectable");
    }

    #[test]
    fn a_begin_with_nothing_after_it_never_started() {
        let scratch = Scratch::new("neverstarted");
        scratch.journal(&[begin("tx1", &scratch.root(), 3)], &limits());
        scratch.staging("tx1");
        scratch.file("a.txt", b"untouched");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert_eq!(verdict_for(&plan, "tx1"), &TransactionVerdict::NeverStarted { id: id("tx1") });

        let report = execute_recovery(&scratch.root(), &scratch.state(), &plan, 5_000, &limits())
            .expect("execute");
        assert_eq!(report.rolled_back, vec![id("tx1")]);
        assert_eq!(report.staging_removed, 1);
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"untouched");

        // The rollback record is durable, so the next pass sees a closed
        // transaction rather than repeating the judgement.
        let next = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert_eq!(
            verdict_for(&next, "tx1"),
            &TransactionVerdict::RolledBackAlready { id: id("tx1") }
        );
    }

    #[test]
    fn a_rollback_record_is_terminal() {
        let scratch = Scratch::new("rolledback");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
                rollback("tx1"),
            ],
            &limits(),
        );
        scratch.file("a.txt", b"whatever the user did since");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert_eq!(
            verdict_for(&plan, "tx1"),
            &TransactionVerdict::RolledBackAlready { id: id("tx1") }
        );

        execute_recovery(&scratch.root(), &scratch.state(), &plan, 5_000, &limits())
            .expect("execute");
        assert_eq!(
            fs::read(scratch.root().join("a.txt")).expect("read"),
            b"whatever the user did since",
            "an already-rolled-back transaction must not be undone twice"
        );
    }

    #[test]
    fn an_unfinished_transaction_is_undone_in_reverse_order() {
        let scratch = Scratch::new("reverse");
        let first = scratch.put_blob(b"one-before", &limits());
        let second = scratch.put_blob(b"two-before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 2),
                undo("tx1", "one.txt", Some(&first), file_meta(10)),
                undo("tx1", "nested/two.txt", Some(&second), file_meta(10)),
                applied("tx1", 0, "one.txt"),
                applied("tx1", 1, "nested/two.txt"),
            ],
            &limits(),
        );
        scratch.file("one.txt", b"one-after");
        scratch.file("nested/two.txt", b"two-after");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        let TransactionVerdict::NeedsRollback { undo, .. } = verdict_for(&plan, "tx1") else {
            panic!("expected NeedsRollback, got {:?}", verdict_for(&plan, "tx1"));
        };
        assert_eq!(
            undo.iter().map(|entry| entry.path.clone()).collect::<Vec<_>>(),
            vec![PathBuf::from("nested/two.txt"), PathBuf::from("one.txt")],
            "undo must replay in reverse application order"
        );

        let report = execute_recovery(&scratch.root(), &scratch.state(), &plan, 5_000, &limits())
            .expect("execute");
        assert_eq!(report.rolled_back, vec![id("tx1")]);
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(fs::read(scratch.root().join("one.txt")).expect("read"), b"one-before");
        assert_eq!(fs::read(scratch.root().join("nested/two.txt")).expect("read"), b"two-before");
    }

    #[test]
    fn a_prior_of_absent_is_deleted_rather_than_emptied() {
        let scratch = Scratch::new("absentprior");
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "created.txt", None, FileMeta::ABSENT),
                applied("tx1", 0, "created.txt"),
            ],
            &limits(),
        );
        scratch.file("created.txt", b"the transaction made this");

        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert_eq!(report.rolled_back, vec![id("tx1")]);
        assert!(
            !scratch.root().join("created.txt").exists(),
            "undo of a creation is a delete, not an empty file"
        );
    }

    #[test]
    fn a_missing_pre_image_is_impossible_and_nothing_is_written() {
        let scratch = Scratch::new("missingblob");
        let absent = hash_bytes(b"a pre-image nobody ever stored");
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&absent), file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );
        let staging = scratch.staging("tx1");
        scratch.file("a.txt", b"after");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        let TransactionVerdict::Impossible { reason, .. } = verdict_for(&plan, "tx1") else {
            panic!("expected Impossible, got {:?}", verdict_for(&plan, "tx1"));
        };
        assert!(reason.contains("a.txt"), "the reason must name the path: {reason}");
        assert!(reason.contains(&absent), "the reason must name the digest: {reason}");

        let report = execute_recovery(&scratch.root(), &scratch.state(), &plan, 5_000, &limits())
            .expect("execute");
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].0, id("tx1"));
        assert_eq!(report.failed[0].1.code, FsErrorCode::RecoveryImpossible);
        assert!(report.rolled_back.is_empty());
        assert_eq!(
            fs::read(scratch.root().join("a.txt")).expect("read"),
            b"after",
            "an impossible rollback must leave the user's file exactly as it found it"
        );
        assert!(staging.exists(), "the evidence stays for a human");
        assert!(!report.is_clean());
    }

    #[test]
    fn a_pre_image_that_no_longer_hashes_to_its_name_is_impossible() {
        let scratch = Scratch::new("corruptblob");
        let digest = scratch.put_blob(b"before", &limits());
        let blob_path = scratch.state().join(BLOB_DIR_NAME).join(&digest[..2]).join(&digest[2..]);
        fs::write(&blob_path, b"rotten").expect("corrupt the blob");

        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );
        scratch.file("a.txt", b"after");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        let TransactionVerdict::Impossible { reason, .. } = verdict_for(&plan, "tx1") else {
            panic!("expected Impossible, got {:?}", verdict_for(&plan, "tx1"));
        };
        assert!(reason.contains("hashes"), "{reason}");
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"after");
    }

    #[test]
    fn a_file_prior_with_no_captured_pre_image_is_impossible() {
        let scratch = Scratch::new("nopreimage");
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", None, file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );
        scratch.file("a.txt", b"after");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        let TransactionVerdict::Impossible { reason, .. } = verdict_for(&plan, "tx1") else {
            panic!("expected Impossible, got {:?}", verdict_for(&plan, "tx1"));
        };
        assert!(reason.contains("no pre-image was captured"), "{reason}");
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"after");
    }

    #[test]
    fn orphan_staging_directories_are_removed() {
        let scratch = Scratch::new("orphans");
        scratch.journal(&[begin("tx1", &scratch.root(), 1), commit("tx1", 0)], &limits());
        let known = scratch.staging("tx1");
        let orphan = scratch.staging("tx-orphan");
        // Nested content, to prove the sweep is a tree removal and not a
        // single `remove_dir`.
        fs::create_dir_all(orphan.join("deep/deeper")).expect("nest");
        fs::write(orphan.join("deep/deeper/x.tmp"), b"0123456789").expect("write");
        // Litter whose name is not even a legal transaction id.
        let litter = scratch.state().join(STAGING_DIR_NAME).join(".not-an-id");
        fs::create_dir_all(&litter).expect("litter");

        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert_eq!(report.staging_removed, 3);
        assert!(!known.exists());
        assert!(!orphan.exists());
        assert!(!litter.exists());
        assert!(report.freed_bytes >= 10);
    }

    #[test]
    fn recover_is_idempotent() {
        let scratch = Scratch::new("idempotent");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
                begin("tx2", &scratch.root(), 1),
                commit("tx2", 1),
            ],
            &limits(),
        );
        scratch.staging("tx1");
        scratch.staging("tx2");
        scratch.file("a.txt", b"after");

        let first = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("first");
        assert_eq!(first.rolled_back, vec![id("tx1")]);
        assert_eq!(first.left_alone, vec![id("tx2")]);
        assert_eq!(first.staging_removed, 2);
        assert_eq!(first.blobs_pruned, 1);
        assert!(!first.is_clean());
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"before");

        let second = recover(&scratch.root(), &scratch.state(), 6_000, &limits()).expect("second");
        assert!(second.is_clean(), "{second:?}");
        assert!(second.rolled_back.is_empty());
        assert_eq!(second.staging_removed, 0);
        assert_eq!(second.blobs_pruned, 0);
        assert_eq!(second.freed_bytes, 0);
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"before");
    }

    #[test]
    fn recovery_refuses_while_another_process_holds_the_lock() {
        let scratch = Scratch::new("lockbusy");
        scratch.journal(&[begin("tx1", &scratch.root(), 1)], &limits());

        let guard =
            lock::acquire(&scratch.state().join(LOCK_FILE_NAME), "a live peer", 5_000, &limits())
                .expect("peer takes the lock");

        let error = recover(&scratch.root(), &scratch.state(), 5_000, &limits())
            .expect_err("recovery must refuse beside a live writer");
        assert_eq!(error.code, FsErrorCode::LockBusy);
        assert!(error.detail.contains("a live peer"), "{error}");

        guard.release().expect("release");
        // With the peer gone the same call succeeds, proving the refusal was
        // about the lock and not about the journal.
        recover(&scratch.root(), &scratch.state(), 6_000, &limits())
            .expect("recover after release");
    }

    #[test]
    fn a_torn_journal_tail_is_tolerated_and_reported() {
        let scratch = Scratch::new("torntail");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );
        scratch.file("a.txt", b"after");

        // The half-written record a power cut leaves behind.
        let segment = scratch.state().join(JOURNAL_DIR_NAME).join("journal-000000.log");
        let mut file = fs::OpenOptions::new().append(true).open(&segment).expect("open segment");
        file.write_all(b"CFJ1\x40\x00\x00\x00\x11\x22").expect("append torn frame");
        drop(file);

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert!(plan.journal_truncated, "a torn tail must be reported");
        assert_eq!(plan.corrupt_records, 0, "a torn tail is not mid-log damage");
        assert!(matches!(verdict_for(&plan, "tx1"), TransactionVerdict::NeedsRollback { .. }));

        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert_eq!(report.rolled_back, vec![id("tx1")]);
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"before");
    }

    #[test]
    fn damage_in_the_middle_of_the_log_freezes_every_open_transaction() {
        let scratch = Scratch::new("midlog");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );
        scratch.file("a.txt", b"after");

        // Flip a byte inside the second frame's payload. The frames after it
        // still verify, so the reader steps over the hole and counts it as
        // real damage rather than a torn tail.
        let segment = scratch.state().join(JOURNAL_DIR_NAME).join("journal-000000.log");
        let mut bytes = fs::read(&segment).expect("read segment");
        let magic: Vec<usize> = bytes
            .windows(4)
            .enumerate()
            .filter(|(_, window)| *window == b"CFJ1")
            .map(|(offset, _)| offset)
            .collect();
        assert!(magic.len() >= 3, "expected three frames, found {}", magic.len());
        let payload = magic[1] + 12;
        bytes[payload] ^= 0xff;
        fs::write(&segment, &bytes).expect("write segment");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert_eq!(plan.corrupt_records, 1);
        let TransactionVerdict::Impossible { reason, .. } = verdict_for(&plan, "tx1") else {
            panic!("expected Impossible, got {:?}", verdict_for(&plan, "tx1"));
        };
        assert!(reason.contains("failed verification mid-log"), "{reason}");

        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert!(report.rolled_back.is_empty());
        assert_eq!(
            fs::read(scratch.root().join("a.txt")).expect("read"),
            b"after",
            "a log with holes must not authorize a rollback"
        );
    }

    #[test]
    fn a_crash_between_the_rename_and_the_commit_is_undone() {
        let scratch = Scratch::new("crashsim");
        let target = scratch.file("a.txt", b"the original bytes");
        let digest = scratch.put_blob(b"the original bytes", &limits());
        let prior = FileMeta::read(&target).expect("meta");

        let journal_dir = scratch.state().join(JOURNAL_DIR_NAME);
        let mut journal = Journal::open(&journal_dir, &limits()).expect("open");
        journal.append(&begin("tx1", &scratch.root(), 1)).expect("begin");
        journal
            .append(&JournalRecord::Undo {
                id: id("tx1"),
                path: PathBuf::from("a.txt"),
                blob: Some(digest.clone()),
                prior: prior.clone(),
                at_ms: 1_001,
            })
            .expect("undo");

        // The real mutation, published the way the kernel publishes one.
        write_atomic(&target, b"the replacement bytes", &AtomicWriteOptions::durable(), &limits())
            .expect("replace");
        journal.append(&applied("tx1", 0, "a.txt")).expect("applied");

        // The crash: the handle goes away before the commit record exists.
        drop(journal);
        assert_eq!(fs::read(&target).expect("read"), b"the replacement bytes");

        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert_eq!(report.rolled_back, vec![id("tx1")]);
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(
            fs::read(&target).expect("read"),
            b"the original bytes",
            "the pre-image is what makes the crash survivable"
        );
    }

    #[test]
    fn a_plan_the_journal_has_outgrown_is_refused() {
        let scratch = Scratch::new("staleplan");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "a.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );
        scratch.file("a.txt", b"after");

        let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
        assert!(matches!(verdict_for(&plan, "tx1"), TransactionVerdict::NeedsRollback { .. }));

        // A live process finishes the transaction after the plan was made.
        scratch.journal(&[commit("tx1", 1)], &limits());

        let report = execute_recovery(&scratch.root(), &scratch.state(), &plan, 5_000, &limits())
            .expect("execute");
        assert_eq!(report.failed.len(), 1);
        assert!(report.failed[0].1.detail.contains("changed between planning and execution"));
        assert!(report.rolled_back.is_empty());
        assert_eq!(
            fs::read(scratch.root().join("a.txt")).expect("read"),
            b"after",
            "a stale plan must never undo a transaction that has since committed"
        );
    }

    #[test]
    fn an_undo_path_that_escapes_the_root_is_refused() {
        let scratch = Scratch::new("escape");
        let digest = scratch.put_blob(b"before", &limits());
        scratch.journal(
            &[
                begin("tx1", &scratch.root(), 1),
                undo("tx1", "../outside.txt", Some(&digest), file_meta(6)),
                applied("tx1", 0, "../outside.txt"),
            ],
            &limits(),
        );
        let outside = scratch.path.join("outside.txt");
        fs::write(&outside, b"a file the transaction had no business touching").expect("write");

        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert_eq!(report.failed.len(), 1);
        assert!(report.rolled_back.is_empty());
        assert_eq!(
            fs::read(&outside).expect("read"),
            b"a file the transaction had no business touching",
            "a journal record must not be able to steer a write out of the root"
        );
    }

    #[test]
    fn a_staging_tree_deeper_than_the_limit_refuses_instead_of_descending() {
        let scratch = Scratch::new("depthlimit");
        scratch.journal(&[begin("tx1", &scratch.root(), 1), commit("tx1", 0)], &limits());
        let staging = scratch.staging("tx1");
        fs::create_dir_all(staging.join("a/b/c/d/e")).expect("nest");

        let shallow = FsLimits { max_directory_depth: 2, ..limits() };
        let error = recover(&scratch.root(), &scratch.state(), 5_000, &shallow)
            .expect_err("a tree past the depth budget must refuse");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);

        // The same tree sweeps cleanly once the budget allows it, so the
        // refusal was the limit and not the tree.
        let report = recover(&scratch.root(), &scratch.state(), 6_000, &limits()).expect("recover");
        assert_eq!(report.staging_removed, 1);
        assert!(!staging.exists());
    }

    #[test]
    fn a_staging_sweep_past_the_entry_budget_refuses() {
        let scratch = Scratch::new("walklimit");
        scratch.journal(&[begin("tx1", &scratch.root(), 1), commit("tx1", 0)], &limits());
        let staging = scratch.staging("tx1");
        for index in 0..12 {
            fs::write(staging.join(format!("f{index}.tmp")), b"x").expect("write");
        }

        let narrow = FsLimits { max_walk_entries: 4, ..limits() };
        let error = recover(&scratch.root(), &scratch.state(), 5_000, &narrow)
            .expect_err("a tree past the entry budget must refuse");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
    }

    #[test]
    fn pre_images_of_a_refused_transaction_survive_the_collector() {
        let scratch = Scratch::new("keepevidence");
        let kept = scratch.put_blob(b"still needed", &limits());
        let collectable = scratch.put_blob(b"nobody needs this", &limits());
        scratch.journal(
            &[
                // Impossible: a file prior with no captured pre-image, which
                // keeps the transaction open forever.
                begin("tx1", &scratch.root(), 2),
                undo("tx1", "a.txt", Some(&kept), file_meta(12)),
                undo("tx1", "b.txt", None, file_meta(6)),
                applied("tx1", 0, "a.txt"),
            ],
            &limits(),
        );

        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.blobs_pruned, 1, "only the unreferenced pre-image goes");

        let store = BlobStore::open(&scratch.state().join(BLOB_DIR_NAME)).expect("store");
        assert!(store.has(&kept), "a refused transaction keeps the blobs it references");
        assert!(!store.has(&collectable));
    }

    #[test]
    fn verdicts_and_reports_round_trip_through_json() {
        let plan = RecoveryPlan {
            verdicts: vec![
                TransactionVerdict::Complete { id: id("tx1"), applied: 3, committed_at_ms: 1_234 },
                TransactionVerdict::NeedsRollback {
                    id: id("tx2"),
                    undo: vec![UndoEntry {
                        path: PathBuf::from("a.txt"),
                        blob: Some("0".repeat(64)),
                        prior: FileMeta::ABSENT,
                        allowed_current_sha256: Vec::new(),
                    }],
                },
            ],
            journal_truncated: true,
            corrupt_records: 2,
        };
        let json = serde_json::to_string(&plan).expect("serialize");
        assert!(json.contains("\"verdict\":\"needsRollback\""), "{json}");
        assert!(json.contains("\"journalTruncated\":true"), "{json}");
        assert!(json.contains("\"corruptRecords\":2"), "{json}");
        assert_eq!(serde_json::from_str::<RecoveryPlan>(&json).expect("deserialize"), plan);

        let report = RecoveryReport {
            rolled_back: vec![id("tx2")],
            left_alone: vec![id("tx1")],
            completed: vec![CompletedTransaction { id: id("tx1"), committed_at_ms: 1_234 }],
            failed: vec![(id("tx3"), FsError::new(FsErrorCode::RecoveryImpossible, "no blob"))],
            staging_removed: 1,
            blobs_pruned: 2,
            freed_bytes: 4096,
        };
        let json = serde_json::to_string(&report).expect("serialize");
        assert!(json.contains("\"stagingRemoved\":1"), "{json}");
        assert!(json.contains("\"committedAtMs\":1234"), "{json}");
        assert_eq!(serde_json::from_str::<RecoveryReport>(&json).expect("deserialize"), report);
        assert!(!report.is_clean());
        assert!(RecoveryReport::default().is_clean());
    }
}

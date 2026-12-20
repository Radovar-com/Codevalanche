//! Executing a [`MutationPlan`]: one all-or-nothing durable transaction, and
//! the receipt that says what actually happened.
//!
//! ## Where the safety of the two-phase design actually lives
//!
//! Splitting plan from apply buys nothing on its own. A plan resolved against
//! bytes read at 12:00:00 and executed at 12:00:07 is a plan that can overwrite
//! seven seconds of somebody else's work, and being able to render it in
//! between does not change that. What makes the split safe is one narrow thing:
//! [`plan_to_transaction`] turns every digest the plan *recorded at planning
//! time* into a [`Precondition`] the durable-write kernel *checks at apply
//! time*. A write over an existing file becomes
//! [`Precondition::ContentHash`] on that file's before digest; a creation
//! becomes [`Precondition::Absent`]. So the plan is not merely a description of
//! the edit — it is the evidence that the world still looks the way the edit
//! assumed, and the transaction refuses the whole batch when it does not.
//! Everything else here is bookkeeping around that conversion.
//!
//! ## What this module does not decide
//!
//! Whether the edit is allowed, whether the anchor was unique, whether the path
//! is protected — all of that is settled in [`crate::patch`] before a plan
//! exists. This module never re-litigates it. It converts, executes, and
//! records, and each of the three has exactly one way to fail loudly.
//!
//! ## Applying is not replaying
//!
//! [`apply_plan`] is deliberately **not** idempotent; see its documentation.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use codevalanche_fs_journal::meta::hash_file;
use codevalanche_fs_journal::ops::{FileOp, OpOutcome, Precondition, TransactionId, TransactionPlan};
use codevalanche_fs_journal::recovery::RecoveryReport;
use codevalanche_fs_journal::txn::{execute, CommitObserver, TransactionContext, TransactionReceipt};
use codevalanche_fs_journal::{FileMeta, FsError, FsErrorCode, FsLimits};
use codevalanche_sha256::sha256_hex;
use codevalanche_text_core::encoding::{encode_like, ByteOrderMark, DecodedText, Newline};

use crate::error::{WorkspaceError, WorkspaceErrorCode, WorkspaceResult};
use crate::intent::{AnchorResolution, MutationPlan, PlanContent};
use crate::receipt::{MutationReceipt, PathReceipt, ReceiptChain, ReceiptInput};

/// Everything one application needs, and nothing it can mutate about the plan.
///
/// `policy_revision` is here rather than derived from anything on disk because
/// the receipt has to name the rules that were in force. A later argument about
/// whether a write should have been permitted cannot be settled against
/// today's policy document — that one has moved on.
#[derive(Debug, Clone)]
pub struct ApplyInput<'a> {
    pub plan: &'a MutationPlan,
    /// Codevalanche's bookkeeping directory: journal, pre-image blobs, root lock.
    /// Kept out of the workspace so a batch can never target its own audit
    /// trail.
    pub state_dir: PathBuf,
    pub policy_revision: u64,
    pub fs_limits: FsLimits,
    /// Caller-supplied wall clock. This kernel never reads one.
    pub now_ms: i64,
}

/// The two records one application produces, kept separate on purpose.
///
/// The [`MutationReceipt`] is the product's evidence: chained, digest-sealed,
/// meant to be stored and shown. The [`TransactionReceipt`] is the durable
/// kernel's own account, and it carries `undo_blobs` — the pre-images this
/// change is still keeping alive. A caller that prunes the blob store without
/// passing those digests in its keep-set collects somebody's only copy of their
/// old file, so collapsing the two into one summary would delete the field that
/// prevents that.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyOutcome {
    pub receipt: MutationReceipt,
    pub transaction: TransactionReceipt,
}

/// Executes a plan as one durable transaction and seals its receipt onto
/// `chain`.
///
/// # This is not idempotent, and must not be made so
///
/// Re-applying a plan that already committed fails: the write whose
/// precondition was the *old* digest meets the new one, and the durable kernel
/// refuses with its stale-baseline code. That failure is correct and it is the
/// point. An apply that quietly succeeded the second time would mean the
/// precondition was not being checked, which is the same as having no
/// optimistic concurrency at all — and the caller retrying after a timeout
/// would have no way to learn whether the first attempt landed. Recovery of an
/// interrupted transaction is [`recover_workspace`]'s job, not a retry's.
///
/// # Why the receipt is sealed afterwards
///
/// Every digest, byte count and action in the receipt comes from the
/// transaction's own outcomes and from the bytes now on disk — never from the
/// plan. The plan is what was intended; the outcomes are what happened. A
/// receipt built from intentions is a receipt that can be wrong in exactly the
/// case anybody will ever read it.
///
/// # Errors
///
/// * [`WorkspaceErrorCode::EmptyBatch`] — the plan changes nothing. Sealing a
///   receipt for it would spend a link of the chain on a non-event.
/// * [`WorkspaceErrorCode::PathInvalid`] — the batch id cannot name a
///   directory.
/// * [`WorkspaceErrorCode::DurableWrite`] — the transaction refused or rolled
///   back, carrying the durable kernel's own code as `upstream`.
/// * [`WorkspaceErrorCode::ReceiptInvalid`] — the plan is internally
///   inconsistent, or the outcomes cannot be turned into a truthful receipt.
pub fn apply_plan(
    input: ApplyInput<'_>,
    chain: &mut ReceiptChain,
) -> WorkspaceResult<ApplyOutcome> {
    let ApplyInput { plan, state_dir, policy_revision, fs_limits, now_ms } = input;
    if plan.contents.is_empty() {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::EmptyBatch,
            "the plan touches no path; a receipt for a batch that changed nothing is a link of \
             the audit chain spent on a non-event",
        ));
    }

    let transaction_plan = plan_to_transaction(plan, &fs_limits)?;
    // Surveyed before the transaction starts, because after it commits the
    // prior sizes are gone. The digests are not read here — those come from the
    // pre-images the transaction itself captures under the lock — so a file
    // that changes between this survey and the lock is caught by its
    // precondition and never reaches a receipt.
    let facts = survey_ops(&plan.root, &transaction_plan.ops)?;

    let context = TransactionContext {
        root: plan.root.clone(),
        state_dir,
        limits: fs_limits,
        commit_observer: CommitPause::from_executable_directory().map(CommitPause::into_observer),
    };
    let transaction = execute(context, transaction_plan, now_ms)
        .map_err(|error| WorkspaceError::from_fs(&error))?;
    if !transaction.is_success() {
        return Err(rolled_back(&transaction));
    }

    let paths = seal_paths(plan, &facts, &transaction, &fs_limits)?;
    let receipt = chain.append(ReceiptInput {
        batch_id: plan.batch_id.clone(),
        summary: plan.summary.clone(),
        root: plan.root.to_string_lossy().into_owned(),
        policy_revision,
        paths,
        plan_sha256: plan.plan_sha256.clone(),
        at_ms: now_ms,
    });
    Ok(ApplyOutcome { receipt, transaction })
}

/// The seam's control file, read from the directory the RUNNING EXECUTABLE
/// lives in. See [`CommitPause`] for why that directory and no other.
const PAUSE_CONTROL_FILE: &str = "codevalanche-workspace-mutation-test-pause.json";
/// A stray control file must not be able to wedge a real write forever. Long
/// enough that no test can lose the race, short enough that a mistake is a hang
/// somebody notices rather than a machine that never writes again.
const PAUSE_MAX_WAIT_MS: u128 = 120_000;
/// How often the paused thread looks at the ack file. A poll rather than a
/// watch because the observer is only ever reached in a test, and a filesystem
/// watcher would be a dependency the shipping kernel pays for.
const PAUSE_POLL_MS: u64 = 2;

/// A deterministic, observable stop inside a transaction's commit — the seam a
/// crash-recovery test needs and cannot get any other way.
///
/// # The race this removes
///
/// `codevalanche-workspace-mutation-engine-differential` proves that a hard
/// kill mid-transaction is rolled back to the pre-images. To prove it, the kill
/// has to land while the transaction is genuinely in flight, and the test used
/// to find that moment by polling for the staging directory and then racing the
/// host: too early and the request is still being written (the host dies
/// mid-write and the client sees EPIPE), too late and the transaction has
/// committed and the case degrades into "an uninterrupted transaction applies",
/// which is what it silently shipped as once already. Neither end of that race
/// is decided by this code, so the case's honesty depended on timing.
///
/// Worse, the earliest observable moment is *too early to be evidence*: a
/// transaction killed before its first operation carries no `Applied` record,
/// and recovery correctly classifies that as never-started and sweeps it. The
/// tree was never damaged, so "the files are all original" proves nothing about
/// restoring anything.
///
/// So the boundary has to be after a chosen number of operations are published
/// and journalled. That instant exists only inside
/// `codevalanche_fs_journal::txn`, which exposes it as
/// [`CommitObserver`] and attaches no meaning to it. The meaning is here.
///
/// # Where the control file lives, and why that is the whole safety argument
///
/// Not an environment variable: the host's environment is deliberately
/// allow-listed down to `SYSTEMROOT`/`TEMP`-class prerequisites by
/// `buildCodevalancheDesktopNativeChildEnv`, and widening that list so a test
/// flag could reach the child would trade a real security property for a test
/// convenience.
///
/// Not a file inside the workspace or its state directory either: an agent
/// writes into the workspace, so a control file there would be a way for
/// repository content to stall the very transaction that is applying it.
///
/// The control file is read from the directory of the RUNNING EXECUTABLE. In
/// any real installation that is the program directory, which the user's agent
/// does not write to — and anybody who can write a file next to the host binary
/// can replace the host binary, so the seam adds no reachable capability. In the
/// differential test it is `target/release/`, which the test owns.
///
/// # The shape
///
/// `{"afterOps": <n>, "ackPath": "<absolute path>"}`. Publish `afterOps`
/// operations, create the ack file naming the boundary reached, then block until
/// the ack file is removed — or until [`PAUSE_MAX_WAIT_MS`] elapses, after which
/// the transaction continues normally. The cap is what stops a forgotten control
/// file from being a way to wedge somebody's writes; the deletion-driven release
/// is what lets a test hold the host exactly as long as it needs.
///
/// It is deliberately not `#[cfg(test)]`: the process that has to stop is the
/// release host binary the differential test drives over the NDJSON protocol,
/// not a unit test inside this crate. A `cfg` seam would be absent from the only
/// build that can exhibit the property.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitPause {
    after_ops: usize,
    ack_path: PathBuf,
}

impl CommitPause {
    fn from_executable_directory() -> Option<Self> {
        let control = std::env::current_exe().ok()?.parent()?.join(PAUSE_CONTROL_FILE);
        let raw = std::fs::read_to_string(control).ok()?;
        let pause: Self = serde_json::from_str(&raw).ok()?;
        // Zero would name a boundary before any operation is published, which is
        // exactly the never-started case recovery sweeps and which therefore
        // proves nothing about restoring bytes.
        if pause.after_ops == 0 || pause.ack_path.as_os_str().is_empty() {
            return None;
        }
        Some(pause)
    }

    fn into_observer(self) -> CommitObserver {
        CommitObserver::new(move |index| self.reached(index))
    }

    fn reached(&self, index: usize) {
        if index + 1 != self.after_ops {
            return;
        }
        // The count is written into the file rather than an empty touch, so the
        // observer that reads it can assert WHICH boundary it is looking at
        // instead of trusting that only one exists.
        if codevalanche_fs_journal::atomic::write_scratch_file(&self.ack_path, format!("{}\n", index + 1).as_bytes()).is_err() {
            return;
        }
        let started = std::time::Instant::now();
        while self.ack_path.exists() && started.elapsed().as_millis() < PAUSE_MAX_WAIT_MS {
            std::thread::sleep(std::time::Duration::from_millis(PAUSE_POLL_MS));
        }
    }
}

/// Converts a plan into the durable kernel's vocabulary, attaching to every
/// operation the precondition that makes the two-phase design safe.
///
/// **This function is the safety story.** Each entry in
/// [`MutationPlan::contents`] becomes one [`FileOp`], and the digest the plan
/// recorded for that path at planning time becomes the operation's
/// [`Precondition`]:
///
/// | plan says | precondition | what it refuses |
/// |---|---|---|
/// | write over a path with a before digest | [`Precondition::ContentHash`] | the file changed since it was read |
/// | write to a path with no before digest | [`Precondition::Absent`] | something appeared at that path |
/// | delete | [`Precondition::ContentHash`] | deleting different bytes than were reviewed |
/// | move | [`Precondition::ContentHash`] on the source | moving a file that is no longer the one that was read |
///
/// Without that column a plan is just a stale description of a workspace and
/// applying it is a blind overwrite. With it, the whole batch refuses before
/// anything is staged.
///
/// The function is pure: it reads no file and consults no clock, so the same
/// plan always converts to the same transaction. The replacement bytes are
/// re-derived from the plan's own text (see below) rather than re-read from
/// disk, which is what keeps that true.
///
/// # Re-deriving the bytes, and why it is a check rather than a guess
///
/// [`PlanContent::Write`] carries LF-normalized text plus the digest of the
/// *encoded* bytes, but not the newline and byte-order-mark conventions that
/// encoding used. Those conventions belong to the file's owner and dropping
/// them turns a one-line edit into a whole-file diff, so they cannot be
/// assumed. `codevalanche_text_core`'s encoder is a function of exactly two things —
/// the terminator and the BOM — so twelve combinations exhaust every byte
/// string it can emit. This walks them and accepts only the one hashing to the
/// digest the plan committed to. That makes the reconstruction a *proof*, not a
/// heuristic, and it closes a real gap: [`crate::patch::plan_sha256`] commits
/// to the content digest and the text length, not to the text bytes, so
/// requiring the re-encoded bytes to hash to that digest is what stops edited
/// plan text from reaching the disk under an approved plan digest.
///
/// # Errors
///
/// * [`WorkspaceErrorCode::PathInvalid`] — the batch id is not usable as a
///   filesystem component. It becomes a directory name under the state
///   directory's staging area, so an id containing a separator is a traversal
///   primitive rather than a cosmetic problem.
/// * [`WorkspaceErrorCode::ReceiptInvalid`] — the plan contradicts itself: a
///   content entry no edit accounts for, two edits disagreeing about one path's
///   before digest, text that cannot produce the digest beside it, or a move
///   with no source digest.
/// * [`WorkspaceErrorCode::DurableWrite`] — the durable kernel refused the
///   assembled plan on its own bounds, with its code preserved as `upstream`.
pub fn plan_to_transaction(
    plan: &MutationPlan,
    limits: &FsLimits,
) -> WorkspaceResult<TransactionPlan> {
    let id = TransactionId::parse(&plan.batch_id).ok_or_else(|| {
        WorkspaceError::new(
            WorkspaceErrorCode::PathInvalid,
            format!(
                "batch id {:?} cannot name a directory, and it names one: the transaction stages \
                 under `<state>/staging/<id>/`. Ids are 1 to 64 characters of [A-Za-z0-9._-] and \
                 may not begin with a dot",
                plan.batch_id
            ),
        )
    })?;

    let mut ops = Vec::with_capacity(plan.contents.len());
    for (path, content) in &plan.contents {
        let before = before_digest(plan, path)?;
        ops.push(match content {
            PlanContent::Write { text, sha256 } => FileOp::WriteFile {
                path: PathBuf::from(path),
                content: encoded_bytes(path, text, sha256)?,
                precondition: match before {
                    Some(digest) => Precondition::ContentHash { sha256: digest.to_owned() },
                    None => Precondition::Absent,
                },
                // A plan may create `docs/adr/0001.md` without a separate
                // directory intent, and the chain it brings into being is
                // journalled for undo either way.
                create_parents: true,
            },
            PlanContent::Delete => FileOp::DeleteFile {
                path: PathBuf::from(path),
                precondition: Precondition::ContentHash {
                    sha256: required_digest(path, before, "delete")?.to_owned(),
                },
            },
            PlanContent::Dir => {
                FileOp::CreateDir { path: PathBuf::from(path), create_parents: true }
            }
            PlanContent::Move { to, overwrite } => FileOp::Move {
                from: PathBuf::from(path),
                to: PathBuf::from(to),
                overwrite: *overwrite,
                precondition: Precondition::ContentHash {
                    sha256: required_digest(path, before, "move")?.to_owned(),
                },
            },
        });
    }

    let transaction =
        TransactionPlan { id, root: plan.root.clone(), ops, summary: plan.summary.clone() };
    // Validated here rather than left to `Transaction::begin`, so a plan that
    // was never going to run is refused before a state directory or a lock file
    // exists to clean up.
    codevalanche_fs_journal::txn::validate_plan(&transaction, limits)
        .map_err(|error| WorkspaceError::from_fs(&error))?;
    Ok(transaction)
}

/// Finishes or undoes whatever the last process left in flight, before any new
/// batch runs.
///
/// This belongs at this layer because the cockpit talks to the workspace
/// kernel and has no reason to know the durable kernel exists. Skipping it
/// after a crash is not merely untidy: an interrupted transaction still holds
/// pre-images and a staging area, and the first [`apply_plan`] afterwards would
/// run against a tree that is neither the before nor the after.
///
/// Idempotent, unlike [`apply_plan`]: everything it does leaves a durable mark
/// that changes the next classification, so a second call in a row reports
/// [`RecoveryReport::is_clean`].
///
/// # Errors
///
/// [`WorkspaceErrorCode::DurableWrite`], carrying the durable kernel's code.
/// `lock_busy` means another Codevalanche window is driving this root right now and
/// the honest response is to say so, not to retry harder.
pub fn recover_workspace(
    root: &Path,
    state_dir: &Path,
    now_ms: i64,
    limits: &FsLimits,
) -> WorkspaceResult<RecoveryReport> {
    codevalanche_fs_journal::recovery::recover(root, state_dir, now_ms, limits)
        .map_err(|error| WorkspaceError::from_fs(&error))
}

/// Every (terminator, BOM) pair the text kernel's encoder can produce, most
/// common first.
///
/// Exhaustive by construction: the encoder branches on
/// `Newline::terminator()`, which collapses to one of three byte sequences, and
/// on `ByteOrderMark::bytes()`, which is one of four prefixes. `Newline::None`
/// and `Newline::Mixed` are absent because they are not new outputs —
/// `terminator()` maps them onto `\n` and onto their dominant kind
/// respectively.
const ENCODINGS: [(Newline, ByteOrderMark); 12] = [
    (Newline::Lf, ByteOrderMark::None),
    (Newline::Crlf, ByteOrderMark::None),
    (Newline::Lf, ByteOrderMark::Utf8),
    (Newline::Crlf, ByteOrderMark::Utf8),
    (Newline::Cr, ByteOrderMark::None),
    (Newline::Cr, ByteOrderMark::Utf8),
    (Newline::Lf, ByteOrderMark::Utf16Le),
    (Newline::Crlf, ByteOrderMark::Utf16Le),
    (Newline::Cr, ByteOrderMark::Utf16Le),
    (Newline::Lf, ByteOrderMark::Utf16Be),
    (Newline::Crlf, ByteOrderMark::Utf16Be),
    (Newline::Cr, ByteOrderMark::Utf16Be),
];

/// The bytes a `Write` entry must land on disk, proven against its own digest.
fn encoded_bytes(path: &str, text: &str, sha256: &str) -> WorkspaceResult<Vec<u8>> {
    for (newline, bom) in ENCODINGS {
        let like = DecodedText {
            text: String::new(),
            newline,
            bom,
            trailing_newline: false,
            lossy: false,
        };
        let bytes = encode_like(text, &like);
        if sha256_hex(&bytes) == sha256 {
            return Ok(bytes);
        }
    }
    Err(inconsistent(
        path,
        format!(
            "the plan's text for this path cannot be encoded to {sha256}, the digest the plan \
             itself records for it; the text was changed after the plan was hashed, and writing \
             it would put bytes on disk that nobody approved"
        ),
    ))
}

/// The digest the plan recorded for `path` before the batch, or `None` when the
/// path did not exist.
///
/// Every edit touching a path carries the same before digest by construction,
/// so disagreement is not an ambiguity to resolve — it is a plan that has been
/// tampered with or a planner bug, and either way the safest reading is the one
/// that refuses.
fn before_digest<'a>(plan: &'a MutationPlan, path: &str) -> WorkspaceResult<Option<&'a str>> {
    let mut found: Option<Option<&str>> = None;
    for edit in plan.edits.iter().filter(|edit| edit.path == path) {
        let digest = edit.before_sha256.as_deref();
        match found {
            None => found = Some(digest),
            Some(seen) if seen == digest => {}
            Some(seen) => {
                return Err(inconsistent(
                    path,
                    format!(
                        "two edits disagree about what this path held before the batch: {seen:?} \
                         and {digest:?}. One of them would become the precondition and the other \
                         would be silently discarded"
                    ),
                ))
            }
        }
    }
    found.ok_or_else(|| {
        inconsistent(
            path,
            "the plan changes this path but no edit accounts for it, so there is no before digest \
             to make a precondition from and the write would be unconditional",
        )
    })
}

/// The before digest for an operation that cannot be expressed without one.
///
/// A delete or a move with no digest means the source is a directory. Both the
/// receipt and the undo break there: [`PathReceipt`]'s vocabulary has no way to
/// state what a moved or deleted directory contained, and the durable kernel
/// reverses a directory move by the inverse rename only — a crash mid-move
/// leaves it reporting the transaction as unrecoverable rather than guessing.
/// Refusing at conversion turns both of those into one sentence the caller can
/// act on, before anything is at risk.
fn required_digest<'a>(
    path: &str,
    before: Option<&'a str>,
    action: &str,
) -> WorkspaceResult<&'a str> {
    before.ok_or_else(|| {
        inconsistent(
            path,
            format!(
                "the plan would {action} this path but recorded no content digest for it, which \
                 means it is a directory: this kernel will not seal a receipt that cannot say \
                 what was {action}d, and the durable-write kernel cannot restore a directory \
                 {action} after a crash"
            ),
        )
    })
}

/// A plan that contradicts itself is evidence that does not verify, which is
/// what [`WorkspaceErrorCode::ReceiptInvalid`] means. It is deliberately not
/// caller-fixable: no rewording of the request repairs it.
fn inconsistent(path: &str, detail: impl Into<String>) -> WorkspaceError {
    WorkspaceError::new(WorkspaceErrorCode::ReceiptInvalid, detail).with_path(path)
}

/// Which receipt action an operation will need, once it is known to have
/// happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Write,
    Delete,
    Mkdir,
    Move,
}

/// What the receipt needs about one operation that the operation's *outcome*
/// cannot supply.
///
/// Captured before the plan is handed to the transaction, because the
/// transaction consumes it and the prior byte counts stop being observable the
/// moment it commits.
#[derive(Debug)]
struct OpFacts {
    /// The [`MutationPlan::contents`] key this operation came from, which for a
    /// move is the source and not the destination the outcome will name.
    key: String,
    action: Action,
    /// Size of the pre-image, or zero when there was nothing there.
    bytes_before: u64,
}

/// Reads the prior size of every path an operation replaces.
fn survey_ops(root: &Path, ops: &[FileOp]) -> WorkspaceResult<Vec<OpFacts>> {
    let mut facts = Vec::with_capacity(ops.len());
    for op in ops {
        let (key, action) = match op {
            FileOp::WriteFile { path, .. } => (path, Action::Write),
            FileOp::DeleteFile { path, .. } => (path, Action::Delete),
            FileOp::CreateDir { path, .. } => (path, Action::Mkdir),
            FileOp::Move { from, .. } => (from, Action::Move),
            other => {
                return Err(inconsistent(
                    &other
                        .touched_paths()
                        .first()
                        .map(|path| path.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    format!(
                        "the conversion produced a `{}` operation, which no plan content maps to \
                         and no receipt action describes",
                        other.label()
                    ),
                ))
            }
        };
        let key = key.to_string_lossy().into_owned();
        let bytes_before = match action {
            Action::Mkdir => 0,
            _ => {
                let prior = FileMeta::read(&workspace_join(root, &key))
                    .map_err(|error| WorkspaceError::from_fs(&error))?;
                if prior.read_only {
                    return Err(WorkspaceError::from_fs(
                        &FsError::new(
                            FsErrorCode::PermissionDenied,
                            "workspace mutation refuses a read-only target",
                        )
                        .with_path(&key),
                    ));
                }
                prior.size
            }
        };
        facts.push(OpFacts { key, action, bytes_before });
    }
    Ok(facts)
}

/// Turns the transaction's outcomes into receipt entries.
///
/// Only [`OpOutcome::Applied`] produces an entry. A `NoOp` — a directory that
/// already existed, a delete that raced another delete — changed nothing, and a
/// receipt line for a change that did not happen is a false record that later
/// queries will count.
fn seal_paths(
    plan: &MutationPlan,
    facts: &[OpFacts],
    transaction: &TransactionReceipt,
    limits: &FsLimits,
) -> WorkspaceResult<Vec<PathReceipt>> {
    if facts.len() != transaction.outcomes.len() {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::ReceiptInvalid,
            format!(
                "the transaction reported {} outcomes for {} operations; without a one-to-one \
                 pairing the receipt cannot say which change is which",
                transaction.outcomes.len(),
                facts.len()
            ),
        ));
    }

    let mut entries = Vec::with_capacity(facts.len());
    for (fact, outcome) in facts.iter().zip(&transaction.outcomes) {
        let OpOutcome::Applied { path, after, undo_blob } = outcome else { continue };
        let rel = path.to_string_lossy().into_owned();
        let resolution = resolution_for(plan, &fact.key);
        // Measured from the bytes now on disk, because `FileMeta` carries a
        // size but not a digest. The plan's promised digest is deliberately not
        // reused: a receipt that copied the promise would verify against itself
        // and against nothing else.
        let after_digest = || {
            hash_file(&workspace_join(&plan.root, &rel), limits)
                .map_err(|error| WorkspaceError::from_fs(&error))
        };

        let entry = match fact.action {
            Action::Mkdir => PathReceipt::mkdir(&rel),
            Action::Delete => {
                PathReceipt::delete(&rel, captured(undo_blob, &rel, "deleted")?, fact.bytes_before)
            }
            Action::Write => match undo_blob {
                Some(before) => PathReceipt::write(
                    &rel,
                    before,
                    fact.bytes_before,
                    after_digest()?,
                    after.size,
                    resolution,
                ),
                None => PathReceipt::create(&rel, after_digest()?, after.size),
            },
            Action::Move => PathReceipt::new(
                &rel,
                "move",
                Some(captured(undo_blob, &rel, "moved")?.to_owned()),
                Some(after_digest()?),
                fact.bytes_before,
                after.size,
                resolution,
            ),
        }?;
        entries.push(entry);
    }
    Ok(entries)
}

/// The pre-image digest the transaction captured for a path it destroyed.
///
/// Its absence is not a missing field to shrug at. A delete or a move receipt
/// carries the before digest as the *only* surviving record of what used to be
/// there, and one built without it reads as evidence while asserting nothing.
fn captured<'a>(undo_blob: &'a Option<String>, path: &str, verb: &str) -> WorkspaceResult<&'a str> {
    undo_blob.as_deref().ok_or_else(|| {
        inconsistent(
            path,
            format!(
                "the transaction {verb} this path but captured no pre-image, so the receipt's \
                 only record of what was there would be empty"
            ),
        )
    })
}

/// How the anchor was found for the path, taken from the plan because it is a
/// fact about planning that no outcome can carry.
///
/// When several edits touched one path the loosest match wins. A reviewer
/// scanning a receipt needs to see that *something* on this path was relocated;
/// reporting the strictest match would hide the edit most worth looking at
/// behind the one least worth looking at.
fn resolution_for(plan: &MutationPlan, key: &str) -> AnchorResolution {
    let mut best = AnchorResolution::NotApplicable;
    for edit in plan.edits.iter().filter(|edit| edit.path == key) {
        if looser(edit.resolution, best) {
            best = edit.resolution;
        }
    }
    best
}

/// True when `candidate` warrants more review than `best`.
fn looser(candidate: AnchorResolution, best: AnchorResolution) -> bool {
    if tolerance_rank(candidate) != tolerance_rank(best) {
        return tolerance_rank(candidate) > tolerance_rank(best);
    }
    // Two relocations: the weaker score is the one to surface.
    match (candidate, best) {
        (
            AnchorResolution::Relocated { score_permille: new, .. },
            AnchorResolution::Relocated { score_permille: held, .. },
        ) => new < held,
        _ => false,
    }
}

const fn tolerance_rank(resolution: AnchorResolution) -> u8 {
    match resolution {
        AnchorResolution::NotApplicable => 0,
        AnchorResolution::Exact => 1,
        AnchorResolution::Indentation => 2,
        AnchorResolution::Relocated { .. } => 3,
    }
}

/// Turns a rolled-back transaction into the refusal that caused it.
///
/// The **last** refused outcome is the cause. The earlier ones were rewritten
/// from `Applied` by the rollback and all carry `transaction_state`, which
/// describes the consequence — reading the first one would report "we undid it"
/// where the user needs "the destination is a directory".
fn rolled_back(transaction: &TransactionReceipt) -> WorkspaceError {
    let cause = transaction
        .outcomes
        .iter()
        .rev()
        .find_map(|outcome| match outcome {
            OpOutcome::Refused { path, code, detail } => {
                Some(FsError::new(*code, detail.clone()).with_path(path))
            }
            _ => None,
        })
        .unwrap_or_else(|| {
            FsError::transaction_state("the transaction did not commit and recorded no refusal")
        });
    let mut mapped = WorkspaceError::from_fs(&cause);
    mapped.detail = format!(
        "the batch ended {} and nothing it changed survives: {}",
        transaction.state.as_str(),
        mapped.detail
    );
    mapped
}

/// Joins a validated forward-slash workspace path onto the root, one component
/// at a time.
///
/// Component-wise because [`PathBuf::push`] replaces the whole buffer when
/// handed something the OS reads as absolute. The paths here have already been
/// through the kernel's validator, so this is belt-and-braces — but it is one
/// line of belt against a class of bug that writes outside the workspace.
fn workspace_join(root: &Path, rel: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    for part in rel.split('/') {
        path.push(part);
    }
    path
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    use codevalanche_fs_journal::txn::TransactionState;
    use codevalanche_fs_journal::FsErrorCode;
    use codevalanche_text_core::TextLimits;

    use super::*;
    use crate::intent::{EditIntent, MutationBatch, MutationOptions, PlanContent, PlannedEdit};
    use crate::patch::{plan_batch, plan_sha256, PlanInput};
    use crate::policy::PathPolicy;

    const NOW: i64 = 1_700_000_000_000;
    const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

    /// A workspace and a state directory under the OS temp dir, removed on
    /// drop. Never the Codevalanche repository: every path is built from
    /// `std::env::temp_dir()`.
    struct Fixture {
        base: PathBuf,
    }

    impl Fixture {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let base = std::env::temp_dir()
                .join(format!("codevalanche-ws-apply-{}-{label}-{unique}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(base.join("work")).expect("fixture workspace");
            Self { base }
        }

        fn root(&self) -> PathBuf {
            self.base.join("work")
        }

        fn state(&self) -> PathBuf {
            self.base.join("state")
        }

        fn seed(&self, rel: &str, bytes: &[u8]) {
            let path = workspace_join(&self.root(), rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("fixture parent");
            }
            fs::write(&path, bytes).expect("fixture file");
        }

        fn seed_dir(&self, rel: &str) {
            fs::create_dir_all(workspace_join(&self.root(), rel)).expect("fixture directory");
        }

        fn bytes(&self, rel: &str) -> Vec<u8> {
            fs::read(workspace_join(&self.root(), rel)).unwrap_or_else(|_| panic!("read {rel}"))
        }

        fn exists(&self, rel: &str) -> bool {
            workspace_join(&self.root(), rel).exists()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn plan_of(root: &Path, id: &str, edits: Vec<EditIntent>) -> MutationPlan {
        let batch = MutationBatch {
            batch_id: id.to_owned(),
            root: root.to_path_buf(),
            summary: format!("fixture batch {id}"),
            edits,
            baseline: BTreeMap::new(),
            options: MutationOptions::DEFAULT,
        };
        let policy = PathPolicy::allow_all();
        let outcome =
            plan_batch(PlanInput { batch: &batch, policy: &policy, limits: TextLimits::DEFAULT })
                .expect("the fixture batch is plannable");
        assert!(outcome.refusals.is_empty(), "unexpected refusals: {:?}", outcome.refusals);
        outcome.plan.expect("a batch with no refusals has a plan")
    }

    fn run(
        fixture: &Fixture,
        plan: &MutationPlan,
        chain: &mut ReceiptChain,
    ) -> WorkspaceResult<ApplyOutcome> {
        apply_plan(
            ApplyInput {
                plan,
                state_dir: fixture.state(),
                policy_revision: 7,
                fs_limits: FsLimits::DEFAULT,
                now_ms: NOW,
            },
            chain,
        )
    }

    fn entry<'a>(receipt: &'a MutationReceipt, path: &str) -> &'a PathReceipt {
        receipt
            .paths
            .iter()
            .find(|entry| entry.path == path)
            .unwrap_or_else(|| panic!("no receipt entry for {path}"))
    }

    /// A hand-built plan, for the shapes the planner cannot be talked into
    /// producing. Sealed with the real digest so it is a plan and not a prop.
    fn hand_built(
        root: &Path,
        id: &str,
        edits: Vec<PlannedEdit>,
        contents: BTreeMap<String, PlanContent>,
    ) -> MutationPlan {
        let mut plan = MutationPlan {
            batch_id: id.to_owned(),
            root: root.to_path_buf(),
            summary: "hand-built fixture".to_owned(),
            edits,
            contents,
            plan_sha256: String::new(),
        };
        plan.plan_sha256 = plan_sha256(&plan);
        plan
    }

    fn hand_edit(index: usize, path: &str, label: &str, before: Option<&str>) -> PlannedEdit {
        PlannedEdit {
            index,
            path: path.to_owned(),
            label: label.to_owned(),
            span: None,
            resolution: AnchorResolution::NotApplicable,
            before_sha256: before.map(str::to_owned),
            after_sha256: None,
            lines_added: 0,
            lines_removed: 0,
        }
    }

    #[test]
    fn a_three_file_plan_commits_with_every_byte_correct_and_a_verifying_receipt() {
        let fixture = Fixture::new("three-file");
        fixture.seed("src/app.rs", b"fn main() {\n    old();\n}\n");
        fixture.seed("docs/old.md", b"# retired\n");

        let plan = plan_of(
            &fixture.root(),
            "batch-three",
            vec![
                EditIntent::ReplaceAnchor {
                    path: "src/app.rs".to_owned(),
                    anchor: "old();".to_owned(),
                    replacement: "fresh();".to_owned(),
                    expect_occurrences: None,
                },
                EditIntent::CreateFile {
                    path: "src/fresh.rs".to_owned(),
                    content: "pub fn fresh() {}\n".to_owned(),
                },
                EditIntent::DeleteFile { path: "docs/old.md".to_owned() },
            ],
        );

        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("the batch commits");

        assert_eq!(outcome.transaction.state, TransactionState::Committed);
        assert!(outcome.transaction.is_success());
        assert_eq!(outcome.transaction.applied, 3);
        assert_eq!(outcome.transaction.refused, 0);

        assert_eq!(fixture.bytes("src/app.rs"), b"fn main() {\n    fresh();\n}\n");
        assert_eq!(fixture.bytes("src/fresh.rs"), b"pub fn fresh() {}\n");
        assert!(!fixture.exists("docs/old.md"), "the delete must have landed");

        let receipt = &outcome.receipt;
        assert!(receipt.verify_self(), "a freshly sealed receipt verifies");
        assert!(receipt.verify_genesis());
        ReceiptChain::verify(std::slice::from_ref(receipt)).expect("one receipt is a chain");
        assert_eq!(receipt.batch_id, "batch-three");
        assert_eq!(receipt.policy_revision, 7);
        assert_eq!(receipt.at_ms, NOW);
        assert_eq!(receipt.plan_sha256, plan.plan_sha256);
        assert_eq!(receipt.touched(), 3);
        assert_eq!(chain.len(), 1);
        assert_eq!(chain.head(), receipt.sha256);

        let paths: Vec<&str> = receipt.paths.iter().map(|entry| entry.path.as_str()).collect();
        assert_eq!(paths, vec!["docs/old.md", "src/app.rs", "src/fresh.rs"]);

        let edited = entry(receipt, "src/app.rs");
        assert_eq!(edited.action, "write");
        assert_eq!(
            edited.before_sha256.as_deref(),
            Some(sha256_hex(b"fn main() {\n    old();\n}\n").as_str())
        );
        assert_eq!(
            edited.after_sha256.as_deref(),
            Some(sha256_hex(&fixture.bytes("src/app.rs")).as_str())
        );
        assert_eq!(edited.bytes_before, 25);
        assert_eq!(edited.bytes_after, fixture.bytes("src/app.rs").len() as u64);
        assert_eq!(edited.resolution, AnchorResolution::Exact);

        let created = entry(receipt, "src/fresh.rs");
        assert_eq!(created.action, "create");
        assert_eq!(created.before_sha256, None);
        assert_eq!(created.bytes_before, 0);
        assert_eq!(
            created.after_sha256.as_deref(),
            Some(sha256_hex(b"pub fn fresh() {}\n").as_str())
        );

        let removed = entry(receipt, "docs/old.md");
        assert_eq!(removed.action, "delete");
        assert_eq!(removed.before_sha256.as_deref(), Some(sha256_hex(b"# retired\n").as_str()));
        assert_eq!(removed.after_sha256, None);
        assert_eq!(removed.bytes_before, 10);
        assert_eq!(removed.bytes_after, 0);
    }

    #[test]
    fn crlf_and_a_byte_order_mark_survive_the_round_trip() {
        // The plan carries LF text and a digest, never the conventions. If the
        // reconstruction guessed, this file would come back LF and every line
        // would read as changed.
        let fixture = Fixture::new("crlf-bom");
        let mut original = UTF8_BOM.to_vec();
        original.extend_from_slice(b"alpha\r\nbeta\r\n");
        fixture.seed("win.txt", &original);

        let plan = plan_of(
            &fixture.root(),
            "batch-crlf",
            vec![
                EditIntent::ReplaceAnchor {
                    path: "win.txt".to_owned(),
                    anchor: "beta".to_owned(),
                    replacement: "gamma".to_owned(),
                    expect_occurrences: None,
                },
                EditIntent::CreateFile {
                    path: "made.txt".to_owned(),
                    content: "one\r\ntwo\r\n".to_owned(),
                },
            ],
        );

        let mut chain = ReceiptChain::new();
        run(&fixture, &plan, &mut chain).expect("the batch commits");

        let mut expected = UTF8_BOM.to_vec();
        expected.extend_from_slice(b"alpha\r\ngamma\r\n");
        assert_eq!(fixture.bytes("win.txt"), expected);
        assert_eq!(fixture.bytes("made.txt"), b"one\r\ntwo\r\n");
    }

    #[test]
    fn a_precondition_failure_leaves_zero_changes_visible() {
        let fixture = Fixture::new("precondition");
        fixture.seed("a.txt", b"a one\n");
        fixture.seed("b.txt", b"b one\n");
        fixture.seed("c.txt", b"c one\n");

        let plan = plan_of(
            &fixture.root(),
            "batch-stale",
            vec![
                EditIntent::WriteFile { path: "a.txt".to_owned(), content: "a two\n".to_owned() },
                EditIntent::WriteFile { path: "b.txt".to_owned(), content: "b two\n".to_owned() },
                EditIntent::WriteFile { path: "c.txt".to_owned(), content: "c two\n".to_owned() },
            ],
        );

        // The user saves the middle file while the plan is on screen.
        fixture.seed("b.txt", b"b edited by hand\n");

        let mut chain = ReceiptChain::new();
        let error = run(&fixture, &plan, &mut chain).expect_err("the batch must refuse");
        assert_eq!(error.code, WorkspaceErrorCode::DurableWrite);
        assert_eq!(error.upstream.as_deref(), Some(FsErrorCode::StaleBaseline.as_str()));

        assert_eq!(fixture.bytes("a.txt"), b"a one\n", "the first file must be untouched");
        assert_eq!(fixture.bytes("b.txt"), b"b edited by hand\n");
        assert_eq!(fixture.bytes("c.txt"), b"c one\n", "the last file must be untouched");
        assert_eq!(chain.len(), 0, "a refusal must not spend a link of the chain");
    }

    #[test]
    fn a_read_only_target_refuses_the_whole_workspace_batch_before_transaction_start() {
        let fixture = Fixture::new("read-only-policy");
        fixture.seed("locked.txt", b"protected\n");
        fixture.seed("other.txt", b"other\n");
        let locked = workspace_join(&fixture.root(), "locked.txt");
        let mut permissions = fs::metadata(&locked).expect("metadata").permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&locked, permissions).expect("make read-only");

        let plan = plan_of(
            &fixture.root(),
            "batch-read-only",
            vec![
                EditIntent::WriteFile {
                    path: "locked.txt".to_owned(),
                    content: "replaced\n".to_owned(),
                },
                EditIntent::WriteFile {
                    path: "other.txt".to_owned(),
                    content: "changed\n".to_owned(),
                },
            ],
        );

        let mut chain = ReceiptChain::new();
        let error = run(&fixture, &plan, &mut chain).expect_err("read-only target must refuse");
        assert_eq!(error.code, WorkspaceErrorCode::DurableWrite);
        assert_eq!(error.upstream.as_deref(), Some(FsErrorCode::PermissionDenied.as_str()));
        assert_eq!(error.path.as_deref(), Some("locked.txt"));
        assert_eq!(fixture.bytes("locked.txt"), b"protected\n");
        assert_eq!(fixture.bytes("other.txt"), b"other\n");
        assert!(!fixture.state().exists(), "refusal happened after transaction state was created");
        assert_eq!(chain.len(), 0);

        let mut permissions = fs::metadata(&locked).expect("metadata").permissions();
        permissions.set_readonly(false);
        fs::set_permissions(&locked, permissions).expect("clear read-only for cleanup");
    }

    #[test]
    fn a_file_changed_after_planning_is_refused_with_the_durable_kernels_stale_baseline_code() {
        let fixture = Fixture::new("stale-code");
        fixture.seed("target.txt", b"v1\n");
        let plan = plan_of(
            &fixture.root(),
            "batch-drift",
            vec![EditIntent::WriteFile {
                path: "target.txt".to_owned(),
                content: "v2\n".to_owned(),
            }],
        );
        fixture.seed("target.txt", b"v1 plus a hand edit\n");

        let mut chain = ReceiptChain::new();
        let error = run(&fixture, &plan, &mut chain).expect_err("stale target must refuse");
        assert_eq!(error.code, WorkspaceErrorCode::DurableWrite);
        assert_eq!(error.upstream.as_deref(), Some("stale_baseline"));
        assert_eq!(error.path.as_deref(), Some("target.txt"));
        assert!(
            error.detail.contains(&sha256_hex(b"v1\n")),
            "the refusal must name the digest the plan expected: {}",
            error.detail
        );
        assert_eq!(fixture.bytes("target.txt"), b"v1 plus a hand edit\n");
    }

    #[test]
    fn a_rollback_restores_the_exact_prior_bytes() {
        // Operation order is the contents map's order, so `0-keep.txt` is
        // published before `1-src.txt` fails to move onto a directory.
        let fixture = Fixture::new("rollback");
        fixture.seed("0-keep.txt", b"original bytes\n");
        fixture.seed("1-src.txt", b"moving\n");
        fixture.seed("target-dir/inside.txt", b"occupied\n");

        let plan = plan_of(
            &fixture.root(),
            "batch-rollback",
            vec![
                EditIntent::WriteFile {
                    path: "0-keep.txt".to_owned(),
                    content: "replacement\n".to_owned(),
                },
                EditIntent::MovePath {
                    from: "1-src.txt".to_owned(),
                    to: "target-dir".to_owned(),
                    overwrite: true,
                },
            ],
        );

        let mut chain = ReceiptChain::new();
        let error = run(&fixture, &plan, &mut chain).expect_err("the move must fail at commit");
        assert_eq!(error.code, WorkspaceErrorCode::DurableWrite);
        assert_eq!(error.upstream.as_deref(), Some(FsErrorCode::WrongKind.as_str()));
        assert!(
            error.detail.contains("nothing it changed survives"),
            "the refusal must say the batch was undone: {}",
            error.detail
        );

        assert_eq!(
            fixture.bytes("0-keep.txt"),
            b"original bytes\n",
            "a published write must be restored byte for byte"
        );
        assert_eq!(fixture.bytes("1-src.txt"), b"moving\n");
        assert_eq!(fixture.bytes("target-dir/inside.txt"), b"occupied\n");
        assert!(workspace_join(&fixture.root(), "target-dir").is_dir());
        assert_eq!(chain.len(), 0);
    }

    #[test]
    fn the_receipt_chain_advances_across_two_batches_and_verifies() {
        let fixture = Fixture::new("chain");
        fixture.seed("log.txt", b"start\n");

        let mut chain = ReceiptChain::new();
        let first = run(
            &fixture,
            &plan_of(
                &fixture.root(),
                "batch-one",
                vec![EditIntent::CreateFile {
                    path: "one.txt".to_owned(),
                    content: "first\n".to_owned(),
                }],
            ),
            &mut chain,
        )
        .expect("first batch")
        .receipt;

        let second = run(
            &fixture,
            &plan_of(
                &fixture.root(),
                "batch-two",
                vec![EditIntent::WriteFile {
                    path: "log.txt".to_owned(),
                    content: "start\nsecond\n".to_owned(),
                }],
            ),
            &mut chain,
        )
        .expect("second batch")
        .receipt;

        assert_eq!(second.prev_sha256, first.sha256);
        assert!(second.verify_follows(&first));
        assert_eq!(chain.len(), 2);
        assert_eq!(chain.head(), second.sha256);
        ReceiptChain::verify(&[first, second]).expect("both receipts form one chain");
        assert_eq!(fixture.bytes("log.txt"), b"start\nsecond\n");
        assert_eq!(fixture.bytes("one.txt"), b"first\n");
    }

    #[test]
    fn an_unparseable_batch_id_is_refused_before_anything_is_created() {
        let fixture = Fixture::new("bad-id");
        for id in ["bad/id", "bad\\id", "", ".hidden", "..", &"a".repeat(65), "has space"] {
            let plan = plan_of(
                &fixture.root(),
                id,
                vec![EditIntent::CreateFile {
                    path: "made.txt".to_owned(),
                    content: "x\n".to_owned(),
                }],
            );
            let error = plan_to_transaction(&plan, &FsLimits::DEFAULT)
                .expect_err("an id that cannot name a directory must be refused");
            assert_eq!(error.code, WorkspaceErrorCode::PathInvalid, "id {id:?}");
            assert!(
                error.detail.contains("staging"),
                "the refusal must say why the id matters: {}",
                error.detail
            );

            let mut chain = ReceiptChain::new();
            let same = run(&fixture, &plan, &mut chain).expect_err("apply refuses it too");
            assert_eq!(same.code, WorkspaceErrorCode::PathInvalid);
            assert!(!fixture.exists("made.txt"));
            assert!(!fixture.state().exists(), "a refused id must leave no state directory");
        }
    }

    #[test]
    fn a_sixty_four_character_id_is_accepted() {
        // The boundary on the other side of the refusal above.
        let fixture = Fixture::new("long-id");
        let plan = plan_of(
            &fixture.root(),
            &"a".repeat(64),
            vec![EditIntent::CreateFile { path: "made.txt".to_owned(), content: "x\n".to_owned() }],
        );
        plan_to_transaction(&plan, &FsLimits::DEFAULT)
            .expect("64 characters is the limit, not one past it");
    }

    #[test]
    fn recover_workspace_is_idempotent() {
        let fixture = Fixture::new("recover");
        fixture.seed("kept.txt", b"kept\n");
        let mut chain = ReceiptChain::new();
        run(
            &fixture,
            &plan_of(
                &fixture.root(),
                "batch-recover",
                vec![EditIntent::WriteFile {
                    path: "kept.txt".to_owned(),
                    content: "kept and changed\n".to_owned(),
                }],
            ),
            &mut chain,
        )
        .expect("the batch commits");

        let first =
            recover_workspace(&fixture.root(), &fixture.state(), NOW + 1, &FsLimits::DEFAULT)
                .expect("first recovery");
        assert!(first.failed.is_empty(), "a clean shutdown leaves nothing to refuse");
        assert!(first.rolled_back.is_empty(), "a committed transaction is never undone");

        let second =
            recover_workspace(&fixture.root(), &fixture.state(), NOW + 2, &FsLimits::DEFAULT)
                .expect("second recovery");
        let third =
            recover_workspace(&fixture.root(), &fixture.state(), NOW + 3, &FsLimits::DEFAULT)
                .expect("third recovery");
        assert!(second.is_clean(), "the second pass must find nothing to do: {second:?}");
        assert_eq!(second, third, "a settled workspace reports the same thing every time");
        assert_eq!(second.left_alone, first.left_alone);
        assert_eq!(fixture.bytes("kept.txt"), b"kept and changed\n", "recovery changed the tree");
    }

    #[test]
    fn recovering_a_workspace_that_never_ran_a_transaction_is_clean() {
        let fixture = Fixture::new("recover-fresh");
        let report = recover_workspace(&fixture.root(), &fixture.state(), NOW, &FsLimits::DEFAULT)
            .expect("an unused state directory is not an error");
        assert!(report.is_clean());
        assert_eq!(report.left_alone.len(), 0);
    }

    #[test]
    fn reapplying_a_committed_plan_fails_its_own_precondition() {
        // The documented non-idempotence, asserted rather than assumed: the
        // second attempt is what a naive retry after a timeout would do.
        let fixture = Fixture::new("reapply");
        fixture.seed("once.txt", b"before\n");
        let plan = plan_of(
            &fixture.root(),
            "batch-once",
            vec![EditIntent::WriteFile {
                path: "once.txt".to_owned(),
                content: "after\n".to_owned(),
            }],
        );

        let mut chain = ReceiptChain::new();
        run(&fixture, &plan, &mut chain).expect("first application commits");
        let error = run(&fixture, &plan, &mut chain).expect_err("the second must refuse");
        assert_eq!(error.upstream.as_deref(), Some(FsErrorCode::StaleBaseline.as_str()));
        assert_eq!(fixture.bytes("once.txt"), b"after\n");
        assert_eq!(chain.len(), 1, "a refused replay must not extend the chain");
    }

    #[test]
    fn a_directory_that_already_exists_is_left_out_of_the_receipt() {
        let fixture = Fixture::new("noop-dir");
        fixture.seed_dir("existing");

        let plan = plan_of(
            &fixture.root(),
            "batch-noop",
            vec![
                EditIntent::CreateDir { path: "existing".to_owned() },
                EditIntent::CreateFile {
                    path: "existing/made.txt".to_owned(),
                    content: "made\n".to_owned(),
                },
            ],
        );

        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("the batch commits");
        let paths: Vec<&str> =
            outcome.receipt.paths.iter().map(|entry| entry.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["existing/made.txt"],
            "a directory that already existed did not change and must not be claimed"
        );
        assert!(outcome.receipt.verify_self());
    }

    #[test]
    fn a_new_directory_is_recorded_as_mkdir() {
        let fixture = Fixture::new("mkdir");
        let plan = plan_of(
            &fixture.root(),
            "batch-mkdir",
            vec![EditIntent::CreateDir { path: "fresh/nested".to_owned() }],
        );

        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("the batch commits");
        assert!(workspace_join(&fixture.root(), "fresh/nested").is_dir());
        let made = entry(&outcome.receipt, "fresh/nested");
        assert_eq!(made.action, "mkdir");
        assert_eq!(made.before_sha256, None);
        assert_eq!(made.after_sha256, None);
        assert_eq!(made.bytes_before, 0);
        assert_eq!(made.bytes_after, 0);
    }

    #[test]
    fn a_file_move_is_recorded_at_its_destination_with_both_digests() {
        let fixture = Fixture::new("move");
        fixture.seed("from.txt", b"travelling\n");
        fixture.seed_dir("moved");
        let plan = plan_of(
            &fixture.root(),
            "batch-move",
            vec![EditIntent::MovePath {
                from: "from.txt".to_owned(),
                to: "moved/to.txt".to_owned(),
                overwrite: false,
            }],
        );

        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("the move commits");
        assert!(!fixture.exists("from.txt"));
        assert_eq!(fixture.bytes("moved/to.txt"), b"travelling\n");

        let moved = entry(&outcome.receipt, "moved/to.txt");
        assert_eq!(moved.action, "move");
        assert_eq!(moved.before_sha256.as_deref(), Some(sha256_hex(b"travelling\n").as_str()));
        assert_eq!(moved.after_sha256.as_deref(), Some(sha256_hex(b"travelling\n").as_str()));
        assert_eq!(moved.bytes_before, 11);
        assert_eq!(moved.bytes_after, 11);
        assert!(outcome.receipt.verify_self());
    }

    #[test]
    fn a_move_into_a_directory_that_does_not_exist_yet_is_refused_not_improvised() {
        // `FileOp::Move` has no create-parents switch and this module does not
        // invent one: a rename that quietly brought a directory tree into
        // existence would put paths in the workspace that no plan named and no
        // receipt entry accounts for.
        let fixture = Fixture::new("move-no-parent");
        fixture.seed("from.txt", b"travelling\n");
        let plan = plan_of(
            &fixture.root(),
            "batch-move-parent",
            vec![EditIntent::MovePath {
                from: "from.txt".to_owned(),
                to: "absent/to.txt".to_owned(),
                overwrite: false,
            }],
        );

        let mut chain = ReceiptChain::new();
        let error = run(&fixture, &plan, &mut chain).expect_err("the destination has no parent");
        assert_eq!(error.code, WorkspaceErrorCode::DurableWrite);
        assert_eq!(fixture.bytes("from.txt"), b"travelling\n", "the source must survive");
        assert!(!fixture.exists("absent"));
        assert_eq!(chain.len(), 0);
    }

    #[test]
    fn a_directory_move_is_refused_because_no_receipt_can_describe_it() {
        let fixture = Fixture::new("dir-move");
        fixture.seed("adir/inside.txt", b"content\n");
        let plan = plan_of(
            &fixture.root(),
            "batch-dirmove",
            vec![EditIntent::MovePath {
                from: "adir".to_owned(),
                to: "bdir".to_owned(),
                overwrite: false,
            }],
        );

        let error = plan_to_transaction(&plan, &FsLimits::DEFAULT)
            .expect_err("a directory move has no pre-image and no receipt shape");
        assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
        assert_eq!(error.path.as_deref(), Some("adir"));
        assert!(error.detail.contains("directory"), "detail: {}", error.detail);
        assert!(fixture.exists("adir/inside.txt"), "the refusal must change nothing");
    }

    #[test]
    fn each_plan_content_maps_to_the_precondition_that_guards_it() {
        // Pure: no filesystem, no clock. The conversion is the whole safety
        // story, so it is asserted directly rather than only through an apply.
        let root = std::env::temp_dir().join("codevalanche-ws-apply-pure-root");
        let old = sha256_hex(b"old\n");
        let doomed = sha256_hex(b"bye\n");
        let travelling = sha256_hex(b"go\n");

        let mut contents = BTreeMap::new();
        contents.insert("adir".to_owned(), PlanContent::Dir);
        contents.insert(
            "fresh.txt".to_owned(),
            PlanContent::Write { text: "hi\n".to_owned(), sha256: sha256_hex(b"hi\n") },
        );
        contents.insert("gone.txt".to_owned(), PlanContent::Delete);
        contents.insert(
            "keep.txt".to_owned(),
            PlanContent::Write { text: "new\n".to_owned(), sha256: sha256_hex(b"new\n") },
        );
        contents.insert(
            "travel.txt".to_owned(),
            PlanContent::Move { to: "arrived.txt".to_owned(), overwrite: false },
        );

        let plan = hand_built(
            &root,
            "pure",
            vec![
                hand_edit(0, "adir", "createDir", None),
                hand_edit(1, "fresh.txt", "createFile", None),
                hand_edit(2, "gone.txt", "deleteFile", Some(&doomed)),
                hand_edit(3, "keep.txt", "writeFile", Some(&old)),
                hand_edit(4, "travel.txt", "movePath", Some(&travelling)),
            ],
            contents,
        );

        let transaction =
            plan_to_transaction(&plan, &FsLimits::DEFAULT).expect("a consistent plan converts");
        assert_eq!(transaction.id.as_str(), "pure");
        assert_eq!(transaction.root, root);
        assert_eq!(transaction.summary, "hand-built fixture");
        assert_eq!(transaction.ops.len(), 5);

        match &transaction.ops[0] {
            FileOp::CreateDir { path, create_parents } => {
                assert_eq!(path, Path::new("adir"));
                assert!(create_parents);
            }
            other => panic!("expected a directory, got {other:?}"),
        }
        match &transaction.ops[1] {
            FileOp::WriteFile { path, content, precondition, create_parents } => {
                assert_eq!(path, Path::new("fresh.txt"));
                assert_eq!(content, b"hi\n");
                assert_eq!(*precondition, Precondition::Absent);
                assert!(create_parents);
            }
            other => panic!("expected a creation, got {other:?}"),
        }
        match &transaction.ops[2] {
            FileOp::DeleteFile { path, precondition } => {
                assert_eq!(path, Path::new("gone.txt"));
                assert_eq!(*precondition, Precondition::ContentHash { sha256: doomed.clone() });
            }
            other => panic!("expected a deletion, got {other:?}"),
        }
        match &transaction.ops[3] {
            FileOp::WriteFile { path, content, precondition, .. } => {
                assert_eq!(path, Path::new("keep.txt"));
                assert_eq!(content, b"new\n");
                assert_eq!(*precondition, Precondition::ContentHash { sha256: old.clone() });
            }
            other => panic!("expected a replacement, got {other:?}"),
        }
        match &transaction.ops[4] {
            FileOp::Move { from, to, overwrite, precondition } => {
                assert_eq!(from, Path::new("travel.txt"));
                assert_eq!(to, Path::new("arrived.txt"));
                assert!(!overwrite);
                assert_eq!(
                    *precondition,
                    Precondition::ContentHash { sha256: travelling.clone() },
                    "a move's precondition guards the source, which is the file that was read"
                );
            }
            other => panic!("expected a move, got {other:?}"),
        }
    }

    #[test]
    fn text_that_cannot_produce_its_own_digest_is_refused() {
        let root = std::env::temp_dir().join("codevalanche-ws-apply-forged-root");
        let mut contents = BTreeMap::new();
        contents.insert(
            "forged.txt".to_owned(),
            // The digest of different bytes than the text beside it: what a
            // plan looks like after somebody edited the text a user approved.
            PlanContent::Write { text: "smuggled\n".to_owned(), sha256: sha256_hex(b"approved\n") },
        );
        let plan = hand_built(
            &root,
            "forged",
            vec![hand_edit(0, "forged.txt", "writeFile", None)],
            contents,
        );

        let error = plan_to_transaction(&plan, &FsLimits::DEFAULT)
            .expect_err("bytes nobody approved must not reach the disk");
        assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
        assert_eq!(error.path.as_deref(), Some("forged.txt"));
        assert!(error.detail.contains("nobody approved"), "detail: {}", error.detail);
    }

    #[test]
    fn a_content_entry_no_edit_accounts_for_is_refused() {
        let root = std::env::temp_dir().join("codevalanche-ws-apply-orphan-root");
        let mut contents = BTreeMap::new();
        contents.insert(
            "orphan.txt".to_owned(),
            PlanContent::Write { text: "x\n".to_owned(), sha256: sha256_hex(b"x\n") },
        );
        let plan = hand_built(&root, "orphan", Vec::new(), contents);

        let error = plan_to_transaction(&plan, &FsLimits::DEFAULT)
            .expect_err("without an edit there is no before digest, so the write is blind");
        assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
        assert!(error.detail.contains("unconditional"), "detail: {}", error.detail);
    }

    #[test]
    fn two_edits_disagreeing_about_the_before_digest_are_refused() {
        let root = std::env::temp_dir().join("codevalanche-ws-apply-disagree-root");
        let mut contents = BTreeMap::new();
        contents.insert(
            "shared.txt".to_owned(),
            PlanContent::Write { text: "final\n".to_owned(), sha256: sha256_hex(b"final\n") },
        );
        let plan = hand_built(
            &root,
            "disagree",
            vec![
                hand_edit(0, "shared.txt", "replaceAnchor", Some(&sha256_hex(b"one\n"))),
                hand_edit(1, "shared.txt", "replaceAnchor", Some(&sha256_hex(b"two\n"))),
            ],
            contents,
        );

        let error = plan_to_transaction(&plan, &FsLimits::DEFAULT)
            .expect_err("one of the two would be silently discarded");
        assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
        assert!(error.detail.contains("disagree"), "detail: {}", error.detail);
    }

    #[test]
    fn an_empty_plan_is_refused_rather_than_spending_a_chain_link() {
        let fixture = Fixture::new("empty");
        let plan = hand_built(&fixture.root(), "empty", Vec::new(), BTreeMap::new());
        let mut chain = ReceiptChain::new();
        let error = run(&fixture, &plan, &mut chain).expect_err("nothing to do is not a receipt");
        assert_eq!(error.code, WorkspaceErrorCode::EmptyBatch);
        assert_eq!(chain.len(), 0);
        assert!(!fixture.state().exists());
    }

    #[test]
    fn the_loosest_resolution_on_a_path_is_the_one_the_receipt_shows() {
        let root = std::env::temp_dir().join("codevalanche-ws-apply-resolution-root");
        let mut exact = hand_edit(0, "src/a.rs", "replaceAnchor", None);
        exact.resolution = AnchorResolution::Exact;
        let mut weak = hand_edit(1, "src/a.rs", "replaceAnchor", None);
        weak.resolution = AnchorResolution::Relocated { score_permille: 740, line: 12 };
        let mut strong = hand_edit(2, "src/a.rs", "replaceAnchor", None);
        strong.resolution = AnchorResolution::Relocated { score_permille: 980, line: 40 };
        let mut elsewhere = hand_edit(3, "src/b.rs", "replaceAnchor", None);
        elsewhere.resolution = AnchorResolution::Indentation;

        let plan =
            hand_built(&root, "resolution", vec![exact, strong, weak, elsewhere], BTreeMap::new());
        assert_eq!(
            resolution_for(&plan, "src/a.rs"),
            AnchorResolution::Relocated { score_permille: 740, line: 12 },
            "the weakest relocation is the one a reviewer has to see"
        );
        assert_eq!(resolution_for(&plan, "src/b.rs"), AnchorResolution::Indentation);
        assert_eq!(resolution_for(&plan, "src/absent.rs"), AnchorResolution::NotApplicable);
    }

    #[test]
    fn a_relocated_anchor_reaches_the_receipt() {
        let fixture = Fixture::new("relocated");
        fixture.seed("src/lib.rs", b"fn one() {\n    take(a, b);\n}\n");
        let batch = MutationBatch {
            batch_id: "batch-reloc".to_owned(),
            root: fixture.root(),
            summary: "indentation drift".to_owned(),
            edits: vec![EditIntent::ReplaceAnchor {
                // Indented differently from the file, which is exactly the
                // case tolerance exists for.
                path: "src/lib.rs".to_owned(),
                anchor: "        take(a, b);".to_owned(),
                replacement: "        take(a, c);".to_owned(),
                expect_occurrences: None,
            }],
            baseline: BTreeMap::new(),
            options: MutationOptions {
                anchor_tolerance: crate::intent::AnchorTolerance::Indentation,
                ..MutationOptions::DEFAULT
            },
        };
        let policy = PathPolicy::allow_all();
        let plan =
            plan_batch(PlanInput { batch: &batch, policy: &policy, limits: TextLimits::DEFAULT })
                .expect("plannable")
                .plan
                .expect("planned");

        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("the batch commits");
        let touched = entry(&outcome.receipt, "src/lib.rs");
        assert_eq!(
            touched.resolution,
            AnchorResolution::Indentation,
            "the receipt has to show a reviewer that this edit was not a byte-exact match"
        );
        assert_eq!(touched.resolution, plan.edits[0].resolution);
        assert_eq!(
            fixture.bytes("src/lib.rs"),
            b"fn one() {\n    take(a, c);\n}\n",
            "the replacement lands at the target's own nesting level, not the anchor's"
        );
    }

    #[test]
    fn the_outcome_round_trips_as_camel_case_json() {
        let fixture = Fixture::new("json");
        fixture.seed("a.txt", b"one\n");
        let plan = plan_of(
            &fixture.root(),
            "batch-json",
            vec![EditIntent::WriteFile { path: "a.txt".to_owned(), content: "two\n".to_owned() }],
        );
        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("commits");

        let json = serde_json::to_string(&outcome).expect("serialize");
        assert!(json.contains("\"receipt\""), "{json}");
        assert!(json.contains("\"transaction\""), "{json}");
        assert!(json.contains("\"planSha256\""), "nested keys stay camelCase: {json}");
        assert!(json.contains("\"undoBlobs\""), "nested keys stay camelCase: {json}");
        let back: ApplyOutcome = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, outcome);
        assert!(back.receipt.verify_self());
    }

    #[test]
    fn a_transaction_that_exceeds_the_durable_kernels_bounds_is_refused_with_its_own_code() {
        let fixture = Fixture::new("limits");
        let plan = plan_of(
            &fixture.root(),
            "batch-limits",
            vec![EditIntent::CreateFile {
                path: "big.txt".to_owned(),
                content: "x".repeat(200_000),
            }],
        );
        // `FsLimits::TINY` caps a single file at 64 KiB.
        let error = plan_to_transaction(&plan, &FsLimits::TINY)
            .expect_err("a payload past the bound must be refused before the lock");
        assert_eq!(error.code, WorkspaceErrorCode::DurableWrite);
        assert_eq!(error.upstream.as_deref(), Some(FsErrorCode::LimitExceeded.as_str()));
        assert!(!fixture.state().exists());
    }

    #[test]
    fn the_encoding_grid_reproduces_every_shape_the_text_kernel_can_emit() {
        // Adversarial: text with every terminator and a multi-byte character,
        // encoded each of the twelve ways, must be recovered from its digest
        // alone.
        let text = "α line\nβ line\nlast";
        for (newline, bom) in ENCODINGS {
            let like = DecodedText {
                text: String::new(),
                newline,
                bom,
                trailing_newline: false,
                lossy: false,
            };
            let expected = encode_like(text, &like);
            let digest = sha256_hex(&expected);
            let produced = encoded_bytes("probe.txt", text, &digest)
                .unwrap_or_else(|error| panic!("{newline:?}/{bom:?} unrecoverable: {error}"));
            assert_eq!(produced, expected, "{newline:?}/{bom:?}");
        }
    }

    #[test]
    fn an_empty_document_and_a_carriage_return_only_document_both_reconstruct() {
        for text in ["", "\n", "\r", "one", "one\n"] {
            for (newline, bom) in ENCODINGS {
                let like = DecodedText {
                    text: String::new(),
                    newline,
                    bom,
                    trailing_newline: false,
                    lossy: false,
                };
                let expected = encode_like(text, &like);
                let produced = encoded_bytes("probe.txt", text, &sha256_hex(&expected))
                    .expect("every encoding is reachable");
                assert_eq!(produced, expected, "text {text:?} as {newline:?}/{bom:?}");
            }
        }
    }

    #[test]
    fn a_batch_that_creates_a_file_under_a_missing_directory_creates_the_chain() {
        let fixture = Fixture::new("parents");
        let plan = plan_of(
            &fixture.root(),
            "batch-parents",
            vec![EditIntent::CreateFile {
                path: "docs/adr/0001.md".to_owned(),
                content: "# first\n".to_owned(),
            }],
        );
        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("commits");
        assert_eq!(fixture.bytes("docs/adr/0001.md"), b"# first\n");
        assert_eq!(entry(&outcome.receipt, "docs/adr/0001.md").action, "create");
    }

    #[test]
    fn a_creation_racing_something_that_appeared_is_refused_as_already_exists() {
        let fixture = Fixture::new("appeared");
        let plan = plan_of(
            &fixture.root(),
            "batch-appeared",
            vec![EditIntent::CreateFile {
                path: "raced.txt".to_owned(),
                content: "mine\n".to_owned(),
            }],
        );
        fixture.seed("raced.txt", b"somebody else's\n");

        let mut chain = ReceiptChain::new();
        let error = run(&fixture, &plan, &mut chain).expect_err("Absent must be enforced");
        assert_eq!(error.code, WorkspaceErrorCode::DurableWrite);
        assert_eq!(error.upstream.as_deref(), Some(FsErrorCode::AlreadyExists.as_str()));
        assert_eq!(fixture.bytes("raced.txt"), b"somebody else's\n");
    }

    #[test]
    fn the_transaction_receipt_keeps_the_pre_images_alive() {
        // `undo_blobs` is the field a blob-store prune has to honour, so it has
        // to survive to the caller.
        let fixture = Fixture::new("undo-blobs");
        fixture.seed("kept.txt", b"before\n");
        let plan = plan_of(
            &fixture.root(),
            "batch-blobs",
            vec![EditIntent::WriteFile {
                path: "kept.txt".to_owned(),
                content: "after\n".to_owned(),
            }],
        );
        let mut chain = ReceiptChain::new();
        let outcome = run(&fixture, &plan, &mut chain).expect("commits");
        assert_eq!(
            outcome.transaction.undo_blobs.get("kept.txt").map(String::as_str),
            Some(sha256_hex(b"before\n").as_str())
        );
        assert_eq!(outcome.transaction.id.as_str(), "batch-blobs");
        assert_eq!(outcome.transaction.summary, "fixture batch batch-blobs");
    }
}

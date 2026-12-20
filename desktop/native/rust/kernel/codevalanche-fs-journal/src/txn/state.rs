//! The transaction's public state, receipt and context types, and the undo bookkeeping it carries.

use super::*;

/// Where a transaction is in its life, and therefore what it will still accept.
///
/// `Failed` and `RolledBack` are both terminal and both mean "nothing this
/// transaction attempted survives", but they are not the same fact.
/// `Failed` is a refusal — the plan was rejected before any visible change, so
/// there was nothing to undo. `RolledBack` means changes landed and were taken
/// back out. An operator reading a receipt needs to know which of those
/// happened to their files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransactionState {
    Open,
    Prepared,
    Committed,
    RolledBack,
    Failed,
}

impl TransactionState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Prepared => "prepared",
            Self::Committed => "committed",
            Self::RolledBack => "rolled_back",
            Self::Failed => "failed",
        }
    }

    /// True once the lock has been released and the staging area removed, which
    /// is also the point after which no method will do any more work.
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Committed | Self::RolledBack | Self::Failed)
    }
}

/// What a finished transaction did, in the terms the cockpit reports to a user.
///
/// `undo_blobs` is the part with a job beyond reporting: it names the
/// pre-images this transaction is still keeping alive. A caller pruning the
/// blob store passes those digests in the keep-set, and dropping the receipt
/// without doing so is how somebody's only copy of their old file gets
/// collected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionReceipt {
    pub id: TransactionId,
    pub state: TransactionState,
    pub outcomes: Vec<OpOutcome>,
    pub applied: usize,
    pub refused: usize,
    /// Root-relative path to the digest of that path's pre-image.
    pub undo_blobs: BTreeMap<String, String>,
    pub started_ms: i64,
    pub finished_ms: i64,
    pub summary: String,
}

impl TransactionReceipt {
    /// True only when every intended change is on disk.
    ///
    /// Both halves are load-bearing. A rolled-back receipt can still carry
    /// `NoOp` outcomes and no refusals, and a receipt whose state is
    /// `Committed` cannot carry a refusal — checking one without the other
    /// would let a caller treat "we undid all of it" as success.
    pub fn is_success(&self) -> bool {
        self.state == TransactionState::Committed && self.refused == 0
    }
}

/// The three things a caller supplies once for a whole transaction.
///
/// `root` and `state_dir` are separate because they answer to different
/// owners: the root is the user's workspace and the state directory is
/// Codevalanche's bookkeeping. Putting the journal inside the tree it is journalling
/// means a plan can target its own audit trail, so when the state directory
/// *is* inside the root, [`Transaction::begin`] refuses any operation that
/// reaches into it.
#[derive(Debug, Clone)]
pub struct TransactionContext {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    pub limits: FsLimits,
    /// Called once after each operation's `Applied` record is durable, with
    /// that operation's index. `None` in every shipping configuration.
    ///
    /// This crate attaches no meaning to the call and does nothing with what
    /// the observer does — see [`CommitObserver`] for why the *behaviour* is
    /// deliberately somebody else's.
    pub commit_observer: Option<CommitObserver>,
}

/// A callback invoked at the one instant a crash-recovery test needs to exist:
/// after operation `index` has been published **and** its `Applied` record is
/// durable, and before the next operation runs.
///
/// # Why the hook is here and the behaviour is not
///
/// The only honest test of "a hard kill mid-transaction is rolled back" has to
/// kill the host at a point where the journal already says some operations
/// landed. Recovery classifies a transaction with zero `Applied` records as
/// [`crate::recovery::TransactionVerdict::NeverStarted`] and sweeps it, so a
/// kill before commit proves nothing about restoring bytes — the tree was never
/// damaged. The moment worth killing at is therefore inside `commit`, which no
/// caller can reach from outside this module.
///
/// What this crate exposes is only that instant. It does not sleep, wait,
/// signal, read an environment variable or know that a test exists; the
/// observer supplied by
/// `codevalanche_workspace_kernel::apply` does all of that, gated on its own
/// test-only flag. Keeping the policy out of here is what stops a durability
/// kernel from growing a switch that can stall a real user's write.
#[derive(Clone)]
pub struct CommitObserver(Arc<dyn Fn(usize) + Send + Sync>);

impl CommitObserver {
    pub fn new(observer: impl Fn(usize) + Send + Sync + 'static) -> Self {
        Self(Arc::new(observer))
    }

    pub(super) fn reached(&self, index: usize) {
        (self.0)(index);
    }
}

impl fmt::Debug for CommitObserver {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("CommitObserver(..)")
    }
}

/// One captured path: what was there, and the evidence needed to put it back.
///
/// `blob` is `Some` for a regular file and `None` for a directory or for
/// absence, which mirrors the journal's `Undo` record exactly — the in-memory
/// copy and the durable copy have to agree or a crash halfway changes the
/// answer.
#[derive(Debug)]
pub(super) struct UndoTarget {
    pub(super) rel: SafeRelPath,
    pub(super) absolute: PathBuf,
    pub(super) prior: FileMeta,
    pub(super) blob: Option<String>,
}

/// Everything prepare worked out about one operation, so commit has no
/// decisions left to make.
#[derive(Debug)]
pub(super) struct Prepared {
    /// `FileOp::touched_paths` resolved once, in the same order.
    pub(super) resolved: Vec<SafeRelPath>,
    /// Pre-images captured for this operation, in capture order. Rollback walks
    /// them backwards.
    pub(super) undo: Vec<UndoTarget>,
    /// Entries a recursive directory delete will remove, parents before
    /// children. Commit removes them in reverse, which is children first.
    pub(super) subtree: Vec<SafeRelPath>,
    /// Replacement content already written and waiting for the rename that
    /// makes it visible.
    pub(super) staged: Option<AtomicWrite>,
    /// `(where the content is now, where it was)` for an operation whose undo
    /// is the inverse rename rather than a restore from bytes.
    pub(super) undo_rename: Option<(PathBuf, PathBuf)>,
    /// Digest the receipt attributes to this operation, from
    /// `FileOp::undo_source`.
    pub(super) outcome_blob: Option<String>,
}

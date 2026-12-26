//! The evidence a mutation produces.
//!
//! A receipt exists so that "what did the agent change" has an answer that does
//! not require asking the filesystem afterwards. Asking afterwards is not an
//! answer: by then the next batch, the user's editor, or a build step has run,
//! and what you read is the current state rather than the change. The receipt
//! records the before and after digest of every touched path at the moment the
//! batch landed.
//!
//! ## Why the receipts are chained
//!
//! A per-receipt digest proves a receipt was not edited. It proves nothing
//! about the *sequence*: a receipt can be deleted, or two can be swapped, and
//! every remaining digest still checks out. That is the failure mode that
//! matters here — the interesting thing to hide is not a modified record but a
//! removed one. So each receipt commits to the digest of the one before it, and
//! [`ReceiptChain::verify`] walks the links. Removing or reordering a receipt
//! then breaks the chain at a nameable index.
//!
//! The chain is tamper-*evident*, not tamper-proof. Anyone who can rewrite the
//! whole sequence can reseal it. It defends against the accident and the quiet
//! edit, which is what a local audit trail is for; authenticity would need a
//! key, and this kernel holds none.

use serde::{Deserialize, Serialize};

use crate::error::{WorkspaceError, WorkspaceErrorCode, WorkspaceResult};
use crate::intent::AnchorResolution;

/// The receipt format this module writes and understands.
///
/// It is inside the digest. A reader that meets a receipt announcing another
/// version must refuse it rather than interpret the fields it recognizes — a
/// half-understood receipt still reads to a user as evidence.
pub const RECEIPT_FORMAT: &str = "codevalanche-workspace-mutation-receipt/v1";

/// What happened to one path.
///
/// `before_sha256` and `after_sha256` serialize as explicit `null` rather than
/// being omitted. An absent field and a null field must not be confusable here:
/// "this file is gone" is a fact the receipt asserts, not a fact the reader
/// infers from a missing key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathReceipt {
    /// Workspace-relative, forward-slash separated — the same spelling the
    /// policy was evaluated against, so a receipt can be matched back to the
    /// rule that permitted it.
    pub path: String,
    /// One of [`PathReceipt::ACTIONS`], validated on construction.
    pub action: String,
    /// Digest of the bytes before the batch; `None` when the path did not
    /// exist.
    pub before_sha256: Option<String>,
    /// Digest of the bytes after the batch; `None` when the path is gone.
    pub after_sha256: Option<String>,
    pub bytes_before: u64,
    pub bytes_after: u64,
    /// How the anchor was found, so a reviewer can see at a glance which edits
    /// matched exactly and which the kernel had to relocate.
    pub resolution: AnchorResolution,
}

impl PathReceipt {
    /// The closed action vocabulary, sorted.
    ///
    /// Closed because a receipt with a misspelled action is a receipt nobody
    /// can filter on later: the cockpit's "what did this run delete" query
    /// silently misses `"deleted"`, and nothing anywhere reports an error.
    pub const ACTIONS: [&'static str; 5] = ["create", "delete", "mkdir", "move", "write"];

    /// Builds a path receipt, refusing one that cannot be true.
    ///
    /// The pairing rules are enforced here rather than trusted, because the
    /// combinations they exclude are all receipts that describe an impossible
    /// event: a creation that had previous bytes, a deletion that left a
    /// digest, a write with neither a before nor an after.
    pub fn new(
        path: impl Into<String>,
        action: impl Into<String>,
        before_sha256: Option<String>,
        after_sha256: Option<String>,
        bytes_before: u64,
        bytes_after: u64,
        resolution: AnchorResolution,
    ) -> WorkspaceResult<Self> {
        let receipt = Self {
            path: path.into(),
            action: action.into(),
            before_sha256,
            after_sha256,
            bytes_before,
            bytes_after,
            resolution,
        };
        receipt.check().map_err(|reason| {
            WorkspaceError::new(WorkspaceErrorCode::ReceiptInvalid, reason)
                .with_path(receipt.path.clone())
        })?;
        Ok(receipt)
    }

    /// An existing file whose content was replaced.
    pub fn write(
        path: impl Into<String>,
        before_sha256: impl Into<String>,
        bytes_before: u64,
        after_sha256: impl Into<String>,
        bytes_after: u64,
        resolution: AnchorResolution,
    ) -> WorkspaceResult<Self> {
        Self::new(
            path,
            "write",
            Some(before_sha256.into()),
            Some(after_sha256.into()),
            bytes_before,
            bytes_after,
            resolution,
        )
    }

    /// A file that did not exist before this batch.
    pub fn create(
        path: impl Into<String>,
        after_sha256: impl Into<String>,
        bytes_after: u64,
    ) -> WorkspaceResult<Self> {
        Self::new(
            path,
            "create",
            None,
            Some(after_sha256.into()),
            0,
            bytes_after,
            AnchorResolution::NotApplicable,
        )
    }

    /// A file that is gone after this batch. The before digest is required: it
    /// is the only record of what was destroyed.
    pub fn delete(
        path: impl Into<String>,
        before_sha256: impl Into<String>,
        bytes_before: u64,
    ) -> WorkspaceResult<Self> {
        Self::new(
            path,
            "delete",
            Some(before_sha256.into()),
            None,
            bytes_before,
            0,
            AnchorResolution::NotApplicable,
        )
    }

    /// A directory. The one action that legitimately carries no digests, since
    /// a directory has no content to digest.
    pub fn mkdir(path: impl Into<String>) -> WorkspaceResult<Self> {
        Self::new(path, "mkdir", None, None, 0, 0, AnchorResolution::NotApplicable)
    }

    /// True when this entry describes an event that could have happened.
    /// [`MutationReceipt::verify_self`] rechecks it, because a receipt that
    /// arrived over serde never passed through [`PathReceipt::new`].
    pub fn is_well_formed(&self) -> bool {
        self.check().is_ok()
    }

    /// The reason this entry is impossible, or `Ok` when it is not.
    fn check(&self) -> Result<(), String> {
        if self.path.trim().is_empty() {
            return Err("a path receipt with no path names nothing".to_owned());
        }
        if !Self::ACTIONS.contains(&self.action.as_str()) {
            return Err(format!(
                "action {:?} is not one of {:?}; an action nobody can filter on is not a record",
                self.action,
                Self::ACTIONS
            ));
        }
        for (label, digest) in
            [("before", self.before_sha256.as_deref()), ("after", self.after_sha256.as_deref())]
        {
            if let Some(digest) = digest {
                if !is_sha256_hex(digest) {
                    return Err(format!(
                        "the {label} digest {digest:?} is not 64 lowercase hex characters, so it \
                         can never compare equal to a real digest"
                    ));
                }
            }
        }
        match self.action.as_str() {
            "create" => {
                if self.before_sha256.is_some() || self.bytes_before != 0 {
                    return Err(
                        "a create receipt cannot carry a before digest or before bytes: there was \
                         nothing there"
                            .to_owned(),
                    );
                }
                if self.after_sha256.is_none() {
                    return Err(
                        "a create receipt with no after digest records a file that was never \
                         written"
                            .to_owned(),
                    );
                }
            }
            "delete" => {
                if self.after_sha256.is_some() || self.bytes_after != 0 {
                    return Err(
                        "a delete receipt cannot carry an after digest or after bytes: the path \
                         is gone"
                            .to_owned(),
                    );
                }
                if self.before_sha256.is_none() {
                    return Err(
                        "a delete receipt with no before digest is the one record of what was \
                         destroyed, and it is empty"
                            .to_owned(),
                    );
                }
            }
            "mkdir" => {
                if self.before_sha256.is_some()
                    || self.after_sha256.is_some()
                    || self.bytes_before != 0
                    || self.bytes_after != 0
                {
                    return Err(
                        "a mkdir receipt carries no digests and no byte counts: a directory has \
                         no content"
                            .to_owned(),
                    );
                }
            }
            // "write" and "move" both leave bytes behind and both had bytes
            // before. A write with no before is a create and a write with no
            // after is a delete; spelling either of them "write" hides a file
            // that appeared or vanished.
            _ => {
                if self.before_sha256.is_none() || self.after_sha256.is_none() {
                    return Err(format!(
                        "a {} receipt needs both a before and an after digest; with no before it \
                         is a create, with no after it is a delete",
                        self.action
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Everything a receipt asserts, before it is sealed.
///
/// Separate from [`MutationReceipt`] because the digest fields are not the
/// caller's to supply. A caller that could hand over `sha256` could hand over
/// the wrong one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptInput {
    /// The batch this receipt is for, matching [`crate::intent::MutationBatch`]
    /// and the durable transaction id, so the three can be joined.
    pub batch_id: String,
    pub summary: String,
    /// The workspace root, as a string: a receipt read on another machine must
    /// still say where the change happened.
    pub root: String,
    /// The policy revision in force. Without it, a later argument about whether
    /// a write should have been allowed cannot be settled — the rules have
    /// moved on since.
    pub policy_revision: u64,
    pub paths: Vec<PathReceipt>,
    /// Digest of the plan that was executed, tying the receipt to the plan the
    /// user approved.
    pub plan_sha256: String,
    /// Caller-supplied wall clock. This kernel never reads a clock; a receipt
    /// whose time came from inside would be untestable and unreproducible.
    pub at_ms: i64,
}

/// A sealed record of one applied batch, chained to the receipt before it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationReceipt {
    pub format: String,
    pub batch_id: String,
    pub summary: String,
    pub root: String,
    pub policy_revision: u64,
    /// Sorted by path, so two runs that made the same changes in a different
    /// order seal to the same digest.
    pub paths: Vec<PathReceipt>,
    pub plan_sha256: String,
    pub at_ms: i64,
    /// Digest of the previous receipt, or [`MutationReceipt::GENESIS`] for the
    /// first.
    pub prev_sha256: String,
    /// Digest of this receipt's canonical form.
    pub sha256: String,
}

/// The same value with the keys of every object sorted.
fn in_key_order(value: serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Object(object) => {
            let mut entries: Vec<_> = object.into_iter().collect();
            entries.sort_by(|(left, _), (right, _)| left.cmp(right));
            Value::Object(entries.into_iter().map(|(key, value)| (key, in_key_order(value))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(in_key_order).collect()),
        other => other,
    }
}

impl MutationReceipt {
    /// The `prev_sha256` of the first receipt in a chain: 64 zeros, a value no
    /// real digest can collide with by accident.
    pub const GENESIS: &'static str =
        "0000000000000000000000000000000000000000000000000000000000000000";

    /// Seals an input, chained to `prev_sha256`.
    ///
    /// `paths` is sorted first. Ordering by the whole entry rather than by path
    /// alone keeps the result total: two entries for the same path would
    /// otherwise keep whatever order the applier happened to produce, and the
    /// digest would depend on it.
    ///
    /// This cannot refuse — the signature has nowhere to put a refusal — so a
    /// malformed [`PathReceipt`] built by struct literal instead of
    /// [`PathReceipt::new`] seals into a receipt that fails
    /// [`Self::verify_self`] forever after. That is loud, which is the point.
    pub fn seal(input: ReceiptInput, prev_sha256: &str) -> Self {
        let ReceiptInput {
            batch_id,
            summary,
            root,
            policy_revision,
            mut paths,
            plan_sha256,
            at_ms,
        } = input;
        paths.sort_by(|left, right| sort_key(left).cmp(&sort_key(right)));
        let mut receipt = Self {
            format: RECEIPT_FORMAT.to_owned(),
            batch_id,
            summary,
            root,
            policy_revision,
            paths,
            plan_sha256,
            at_ms,
            prev_sha256: prev_sha256.to_owned(),
            sha256: String::new(),
        };
        receipt.sha256 = codevalanche_sha256::sha256_hex(&receipt.digest_input());
        receipt
    }

    /// The bytes the digest is taken over: canonical JSON of every field except
    /// `sha256` itself, listed explicitly.
    ///
    /// Explicitly, not by serializing the struct and deleting one key. Building
    /// the input by hand means adding a field later is a deliberate protocol
    /// change — the compiler does not silently fold it in and break every
    /// existing chain, and whoever adds it has to bump [`RECEIPT_FORMAT`].
    /// The keys are written in order at every level: `serde_json` keeps them as
    /// inserted when any crate of the same build asks for `preserve_order`, and
    /// the same receipt would then have two digests.
    pub fn digest_input(&self) -> Vec<u8> {
        let canonical = in_key_order(serde_json::json!({
            "format": self.format,
            "batchId": self.batch_id,
            "summary": self.summary,
            "root": self.root,
            "policyRevision": self.policy_revision,
            "paths": self.paths,
            "planSha256": self.plan_sha256,
            "atMs": self.at_ms,
            "prevSha256": self.prev_sha256,
        }));
        serde_json::to_vec(&canonical).unwrap_or_default()
    }

    /// True when this receipt is one this module could have written: known
    /// format, well-formed entries, digest matching its content.
    ///
    /// The structural checks are part of it because a receipt that arrived as
    /// JSON never passed a constructor, and "the digest matches" is worth
    /// little if what it commits to is nonsense.
    pub fn verify_self(&self) -> bool {
        self.check().is_ok()
    }

    /// True when this receipt correctly follows `previous`.
    pub fn verify_follows(&self, previous: &Self) -> bool {
        self.prev_sha256 == previous.sha256 && self.verify_self()
    }

    /// True when this receipt is a valid first record.
    pub fn verify_genesis(&self) -> bool {
        self.prev_sha256 == Self::GENESIS && self.verify_self()
    }

    /// How many paths this receipt covers — the count the cockpit renders
    /// without walking the entries.
    pub fn touched(&self) -> usize {
        self.paths.len()
    }

    /// The reason this receipt is not one we could have written, or `Ok`.
    fn check(&self) -> Result<(), String> {
        if self.format != RECEIPT_FORMAT {
            return Err(format!(
                "format {:?} is not {RECEIPT_FORMAT}; refusing to read it as evidence",
                self.format
            ));
        }
        if !is_sha256_hex(&self.prev_sha256) {
            return Err(format!(
                "prevSha256 {:?} is not 64 lowercase hex characters, so it links to nothing",
                self.prev_sha256
            ));
        }
        if !is_sha256_hex(&self.plan_sha256) {
            return Err(format!(
                "planSha256 {:?} is not 64 lowercase hex characters; a receipt that cannot name \
                 the plan it ran is not evidence that the plan ran",
                self.plan_sha256
            ));
        }
        for (index, entry) in self.paths.iter().enumerate() {
            entry.check().map_err(|reason| format!("path {index} ({:?}): {reason}", entry.path))?;
        }
        let expected = codevalanche_sha256::sha256_hex(&self.digest_input());
        if expected != self.sha256 {
            return Err(format!(
                "digest {:?} does not match its content, which seals to {expected}",
                self.sha256
            ));
        }
        Ok(())
    }
}

/// The head of a receipt chain: what to link the next receipt to.
///
/// Deliberately not a log. The receipts themselves live wherever the caller
/// durably puts them; holding a second copy here would create two places that
/// can disagree about what happened, and the one in memory would lose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceiptChain {
    head: String,
    len: usize,
}

impl ReceiptChain {
    /// A chain with nothing in it yet, whose head is the genesis digest.
    pub fn new() -> Self {
        Self { head: MutationReceipt::GENESIS.to_owned(), len: 0 }
    }

    /// Picks a chain back up after a restart.
    ///
    /// Without this the chain would restart from genesis every time the process
    /// does, which produces a second chain that verifies perfectly and hides
    /// the boundary between them. `head` must be a digest shape; `len` is
    /// bookkeeping only.
    pub fn resume(head: impl Into<String>, len: usize) -> WorkspaceResult<Self> {
        let head = head.into();
        if !is_sha256_hex(&head) {
            return Err(WorkspaceError::new(
                WorkspaceErrorCode::ReceiptInvalid,
                format!("chain head {head:?} is not 64 lowercase hex characters"),
            ));
        }
        Ok(Self { head, len })
    }

    /// The digest the next receipt will link to.
    pub fn head(&self) -> &str {
        &self.head
    }

    /// How many receipts this chain has sealed.
    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Seals `input` onto the head and advances it.
    pub fn append(&mut self, input: ReceiptInput) -> MutationReceipt {
        let receipt = MutationReceipt::seal(input, &self.head);
        self.head.clone_from(&receipt.sha256);
        self.len += 1;
        receipt
    }

    /// Walks a sequence and reports the first break.
    ///
    /// Three checks, in this order: the first receipt starts at genesis, each
    /// later one links to the digest of the one before it, and every one
    /// verifies itself. The error names the index and which check failed,
    /// because "the audit trail is broken" is not an actionable sentence and
    /// "receipt 3 does not follow receipt 2" is.
    ///
    /// An empty slice passes: a workspace where nothing has been mutated has an
    /// intact history.
    pub fn verify(receipts: &[MutationReceipt]) -> WorkspaceResult<()> {
        for (index, receipt) in receipts.iter().enumerate() {
            match index.checked_sub(1).and_then(|previous| receipts.get(previous)) {
                None => {
                    if receipt.prev_sha256 != MutationReceipt::GENESIS {
                        return Err(broken(format!(
                            "receipt 0 does not start the chain: its prevSha256 is {:?}, not the \
                             genesis digest — a receipt before it is missing",
                            receipt.prev_sha256
                        )));
                    }
                }
                Some(previous) => {
                    if receipt.prev_sha256 != previous.sha256 {
                        return Err(broken(format!(
                            "receipt {index} does not follow receipt {}: it links to {:?} but \
                             that receipt sealed as {:?} — one was removed or reordered",
                            index - 1,
                            receipt.prev_sha256,
                            previous.sha256
                        )));
                    }
                }
            }
            if let Err(reason) = receipt.check() {
                return Err(broken(format!("receipt {index} fails its own digest: {reason}")));
            }
        }
        Ok(())
    }
}

impl Default for ReceiptChain {
    fn default() -> Self {
        Self::new()
    }
}

fn broken(detail: String) -> WorkspaceError {
    WorkspaceError::new(WorkspaceErrorCode::ReceiptInvalid, detail)
}

/// Lowercase hex only. An uppercase digest is not a different rendering of the
/// same value here — it is a value that will never compare equal to one this
/// kernel produced, which is a silent mismatch rather than a loud one.
fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Total order over a path entry. Named as an alias so the tuple width stays
/// readable.
type SortKey<'a> = (&'a str, &'a str, Option<&'a str>, Option<&'a str>, u64, u64, (u8, u16, usize));

/// Every hashed field participates, so the sort is a total order and no pair of
/// entries can be left in caller order.
fn sort_key(receipt: &PathReceipt) -> SortKey<'_> {
    (
        &receipt.path,
        &receipt.action,
        receipt.before_sha256.as_deref(),
        receipt.after_sha256.as_deref(),
        receipt.bytes_before,
        receipt.bytes_after,
        resolution_key(&receipt.resolution),
    )
}

/// `AnchorResolution` has no `Ord` and this module cannot give it one, so the
/// ordering lives here.
const fn resolution_key(resolution: &AnchorResolution) -> (u8, u16, usize) {
    match *resolution {
        AnchorResolution::Exact => (0, 0, 0),
        AnchorResolution::Indentation => (1, 0, 0),
        AnchorResolution::Relocated { score_permille, line } => (2, score_permille, line),
        AnchorResolution::NotApplicable => (3, 0, 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fixture digests. Sixty-four hex characters, distinguishable at a glance.
    const DIGEST_A: &str = "aa00000000000000000000000000000000000000000000000000000000000001";
    const DIGEST_B: &str = "bb00000000000000000000000000000000000000000000000000000000000002";
    const DIGEST_C: &str = "cc00000000000000000000000000000000000000000000000000000000000003";
    const PLAN: &str = "9100000000000000000000000000000000000000000000000000000000000099";

    fn written(path: &str) -> PathReceipt {
        PathReceipt::write(path, DIGEST_A, 100, DIGEST_B, 120, AnchorResolution::Exact)
            .expect("valid write entry")
    }

    fn input(paths: Vec<PathReceipt>) -> ReceiptInput {
        ReceiptInput {
            batch_id: "batch-1".to_owned(),
            summary: "tidy the fixture".to_owned(),
            root: "/work/fixture".to_owned(),
            policy_revision: 7,
            paths,
            plan_sha256: PLAN.to_owned(),
            at_ms: 1_700_000_000_000,
        }
    }

    fn sealed() -> MutationReceipt {
        MutationReceipt::seal(input(vec![written("src/a.rs")]), MutationReceipt::GENESIS)
    }

    fn chain_of(count: usize) -> Vec<MutationReceipt> {
        let mut chain = ReceiptChain::new();
        (0..count)
            .map(|index| {
                let mut next = input(vec![written(&format!("src/file{index}.rs"))]);
                next.batch_id = format!("batch-{index}");
                next.at_ms += index as i64;
                chain.append(next)
            })
            .collect()
    }

    #[test]
    fn a_sealed_receipt_verifies_itself_and_starts_the_chain() {
        let receipt = sealed();
        assert_eq!(receipt.format, RECEIPT_FORMAT);
        assert_eq!(receipt.prev_sha256, MutationReceipt::GENESIS);
        assert_eq!(receipt.sha256.len(), 64);
        assert!(receipt.verify_self());
        assert!(receipt.verify_genesis());
        assert_eq!(receipt.touched(), 1);
        ReceiptChain::verify(std::slice::from_ref(&receipt))
            .expect("a lone sealed receipt is a chain");
    }

    #[test]
    fn the_genesis_constant_is_sixty_four_zeros() {
        assert_eq!(MutationReceipt::GENESIS.len(), 64);
        assert!(MutationReceipt::GENESIS.bytes().all(|byte| byte == b'0'));
        assert!(is_sha256_hex(MutationReceipt::GENESIS));
    }

    #[test]
    fn the_canonical_form_is_pinned_so_a_field_cannot_be_added_silently() {
        // A golden digest. If this changes, the wire format changed: bump
        // RECEIPT_FORMAT rather than editing the constant.
        let receipt = sealed();
        assert_eq!(
            receipt.sha256,
            "bee740d488bd9f1e11ce7a3f6a561bf09a47c72465c8fe7f5c5959d80905545f",
            "digest input: {}",
            String::from_utf8_lossy(&receipt.digest_input())
        );
    }

    #[test]
    fn the_digest_input_omits_only_the_digest_itself() {
        let receipt = sealed();
        let rendered: serde_json::Value =
            serde_json::from_slice(&receipt.digest_input()).expect("canonical json");
        let object = rendered.as_object().expect("object");
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "atMs",
                "batchId",
                "format",
                "paths",
                "planSha256",
                "policyRevision",
                "prevSha256",
                "root",
                "summary",
            ]
        );
    }

    /// A named tamper, applied to a freshly sealed receipt.
    type Tamper = (&'static str, fn(&mut MutationReceipt));

    #[test]
    fn changing_any_field_breaks_the_receipt() {
        let mutations: Vec<Tamper> = vec![
            ("batchId", |receipt| receipt.batch_id.push('x')),
            ("summary", |receipt| receipt.summary = "something else".to_owned()),
            ("root", |receipt| receipt.root = "/elsewhere".to_owned()),
            ("policyRevision", |receipt| receipt.policy_revision += 1),
            ("atMs", |receipt| receipt.at_ms += 1),
            ("planSha256", |receipt| receipt.plan_sha256 = DIGEST_C.to_owned()),
            ("prevSha256", |receipt| receipt.prev_sha256 = DIGEST_A.to_owned()),
            ("paths.bytesAfter", |receipt| receipt.paths[0].bytes_after += 1),
            ("paths.afterSha256", |receipt| {
                receipt.paths[0].after_sha256 = Some(DIGEST_C.to_owned());
            }),
            ("paths.path", |receipt| receipt.paths[0].path = "src/other.rs".to_owned()),
            ("paths.resolution", |receipt| {
                receipt.paths[0].resolution =
                    AnchorResolution::Relocated { score_permille: 900, line: 4 };
            }),
            ("format", |receipt| {
                receipt.format = "codevalanche-workspace-mutation-receipt/v2".to_owned()
            }),
            ("sha256", |receipt| receipt.sha256 = DIGEST_A.to_owned()),
        ];
        for (field, mutate) in mutations {
            let mut receipt = sealed();
            mutate(&mut receipt);
            assert!(!receipt.verify_self(), "tampering with {field} must break the receipt");
            let error = ReceiptChain::verify(&[receipt]).expect_err("chain must refuse");
            assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
        }
    }

    #[test]
    fn a_chain_of_five_verifies_end_to_end() {
        let receipts = chain_of(5);
        assert_eq!(receipts.len(), 5);
        for (index, receipt) in receipts.iter().enumerate().skip(1) {
            assert_eq!(receipt.prev_sha256, receipts[index - 1].sha256);
            assert!(receipt.verify_follows(&receipts[index - 1]));
        }
        ReceiptChain::verify(&receipts).expect("an untouched chain verifies");
    }

    #[test]
    fn removing_the_middle_receipt_breaks_verification_at_that_index() {
        let mut receipts = chain_of(5);
        receipts.remove(2);
        let error = ReceiptChain::verify(&receipts).expect_err("a gap must be caught");
        assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
        assert!(
            error.detail.starts_with("receipt 2 does not follow receipt 1"),
            "the break must name the index: {}",
            error.detail
        );
    }

    #[test]
    fn reordering_two_receipts_breaks_verification() {
        let mut receipts = chain_of(5);
        receipts.swap(1, 3);
        let error = ReceiptChain::verify(&receipts).expect_err("a swap must be caught");
        assert!(
            error.detail.starts_with("receipt 1 does not follow receipt 0"),
            "detail: {}",
            error.detail
        );
    }

    #[test]
    fn a_chain_that_does_not_start_at_genesis_is_refused_at_index_zero() {
        let mut receipts = chain_of(3);
        receipts.remove(0);
        let error = ReceiptChain::verify(&receipts).expect_err("a truncated head must be caught");
        assert!(
            error.detail.starts_with("receipt 0 does not start the chain"),
            "detail: {}",
            error.detail
        );
    }

    #[test]
    fn an_edited_receipt_is_caught_by_its_own_digest_not_only_by_the_link() {
        // The link into and out of receipt 2 is untouched, so only the self
        // check can catch this one.
        let mut receipts = chain_of(3);
        receipts[2].summary = "smuggled".to_owned();
        let error = ReceiptChain::verify(&receipts).expect_err("must be caught");
        assert!(
            error.detail.starts_with("receipt 2 fails its own digest"),
            "detail: {}",
            error.detail
        );
    }

    #[test]
    fn an_empty_sequence_verifies() {
        ReceiptChain::verify(&[]).expect("nothing mutated is an intact history");
    }

    #[test]
    fn path_order_does_not_affect_the_digest() {
        let one = vec![written("z/last.rs"), written("a/first.rs"), written("m/middle.rs")];
        let other = vec![written("m/middle.rs"), written("z/last.rs"), written("a/first.rs")];
        let first = MutationReceipt::seal(input(one), MutationReceipt::GENESIS);
        let second = MutationReceipt::seal(input(other), MutationReceipt::GENESIS);
        assert_eq!(first.sha256, second.sha256);
        let paths: Vec<&str> = first.paths.iter().map(|entry| entry.path.as_str()).collect();
        assert_eq!(paths, vec!["a/first.rs", "m/middle.rs", "z/last.rs"]);
    }

    #[test]
    fn entries_for_one_path_are_ordered_by_the_whole_entry() {
        let a = PathReceipt::write(
            "src/same.rs",
            DIGEST_A,
            1,
            DIGEST_B,
            2,
            AnchorResolution::Relocated { score_permille: 800, line: 3 },
        )
        .expect("valid");
        let b =
            PathReceipt::write("src/same.rs", DIGEST_A, 1, DIGEST_B, 2, AnchorResolution::Exact)
                .expect("valid");
        let first = MutationReceipt::seal(input(vec![a.clone(), b.clone()]), DIGEST_C);
        let second = MutationReceipt::seal(input(vec![b, a]), DIGEST_C);
        assert_eq!(first.sha256, second.sha256);
        assert_eq!(first.paths[0].resolution, AnchorResolution::Exact);
    }

    #[test]
    fn serialization_round_trips_and_preserves_the_digest() {
        let receipts = chain_of(3);
        let json = serde_json::to_string(&receipts).expect("serialize");
        let back: Vec<MutationReceipt> = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, receipts);
        ReceiptChain::verify(&back).expect("a round trip must not disturb the chain");
        assert!(json.contains("\"prevSha256\""), "wire shape is camelCase: {json}");
        assert!(json.contains("\"beforeSha256\""), "wire shape is camelCase: {json}");
    }

    #[test]
    fn a_null_after_digest_survives_serialization_as_a_stated_fact() {
        let receipt = MutationReceipt::seal(
            input(vec![PathReceipt::delete("src/gone.rs", DIGEST_A, 42).expect("valid")]),
            MutationReceipt::GENESIS,
        );
        let json = serde_json::to_string(&receipt).expect("serialize");
        assert!(json.contains("\"afterSha256\":null"), "the null must be explicit: {json}");
        let back: MutationReceipt = serde_json::from_str(&json).expect("deserialize");
        assert!(back.verify_self());
        assert_eq!(back.sha256, receipt.sha256);
    }

    #[test]
    fn an_invalid_action_is_refused() {
        for action in ["deleted", "WRITE", "", "remove", "write "] {
            let error = PathReceipt::new(
                "src/a.rs",
                action,
                Some(DIGEST_A.to_owned()),
                Some(DIGEST_B.to_owned()),
                1,
                2,
                AnchorResolution::Exact,
            )
            .expect_err("an action nobody can filter on must be refused");
            assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
            assert_eq!(error.path.as_deref(), Some("src/a.rs"));
            assert!(error.detail.contains("is not one of"), "detail: {}", error.detail);
        }
    }

    #[test]
    fn a_receipt_claiming_neither_a_before_nor_an_after_is_refused() {
        for action in ["write", "move"] {
            let error =
                PathReceipt::new("src/a.rs", action, None, None, 0, 0, AnchorResolution::Exact)
                    .expect_err("a change with no before and no after describes nothing");
            assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
            assert!(
                error.detail.contains("both a before and an after"),
                "detail: {}",
                error.detail
            );
        }
    }

    #[test]
    fn the_deletion_pairing_is_enforced() {
        let good = PathReceipt::delete("src/gone.rs", DIGEST_A, 42).expect("valid deletion");
        assert_eq!(good.after_sha256, None);
        assert_eq!(good.bytes_after, 0);
        assert!(good.is_well_formed());

        let with_after = PathReceipt::new(
            "src/gone.rs",
            "delete",
            Some(DIGEST_A.to_owned()),
            Some(DIGEST_B.to_owned()),
            42,
            0,
            AnchorResolution::NotApplicable,
        )
        .expect_err("a deletion that left a digest is not a deletion");
        assert!(with_after.detail.contains("the path is gone"), "detail: {}", with_after.detail);

        let with_bytes = PathReceipt::new(
            "src/gone.rs",
            "delete",
            Some(DIGEST_A.to_owned()),
            None,
            42,
            9,
            AnchorResolution::NotApplicable,
        )
        .expect_err("a deletion that left bytes is not a deletion");
        assert_eq!(with_bytes.code, WorkspaceErrorCode::ReceiptInvalid);

        let without_before = PathReceipt::new(
            "src/gone.rs",
            "delete",
            None,
            None,
            0,
            0,
            AnchorResolution::NotApplicable,
        )
        .expect_err("a deletion with no before digest records nothing");
        assert!(
            without_before.detail.contains("what was destroyed"),
            "detail: {}",
            without_before.detail
        );
    }

    #[test]
    fn the_creation_pairing_is_enforced() {
        let good = PathReceipt::create("src/new.rs", DIGEST_B, 12).expect("valid creation");
        assert_eq!(good.before_sha256, None);
        assert_eq!(good.bytes_before, 0);

        for (before, bytes_before) in
            [(Some(DIGEST_A.to_owned()), 0_u64), (None, 5_u64), (Some(DIGEST_A.to_owned()), 5)]
        {
            let error = PathReceipt::new(
                "src/new.rs",
                "create",
                before,
                Some(DIGEST_B.to_owned()),
                bytes_before,
                12,
                AnchorResolution::NotApplicable,
            )
            .expect_err("a creation cannot have had bytes before");
            assert!(error.detail.contains("nothing there"), "detail: {}", error.detail);
        }

        let no_after = PathReceipt::new(
            "src/new.rs",
            "create",
            None,
            None,
            0,
            0,
            AnchorResolution::NotApplicable,
        )
        .expect_err("a creation with no after digest wrote nothing");
        assert!(no_after.detail.contains("never written"), "detail: {}", no_after.detail);
    }

    #[test]
    fn mkdir_is_the_only_entry_that_carries_no_digests() {
        let dir = PathReceipt::mkdir("src/new-dir").expect("valid mkdir");
        assert!(dir.is_well_formed());
        assert_eq!(dir.before_sha256, None);
        assert_eq!(dir.after_sha256, None);

        let with_digest = PathReceipt::new(
            "src/new-dir",
            "mkdir",
            None,
            Some(DIGEST_B.to_owned()),
            0,
            0,
            AnchorResolution::NotApplicable,
        )
        .expect_err("a directory has no content digest");
        assert!(with_digest.detail.contains("no content"), "detail: {}", with_digest.detail);
    }

    #[test]
    fn a_digest_that_is_not_lowercase_hex_is_refused() {
        for digest in [
            "AA00000000000000000000000000000000000000000000000000000000000001",
            "aa0000000000000000000000000000000000000000000000000000000000001",
            "",
            "not-a-digest",
        ] {
            let error = PathReceipt::new(
                "src/a.rs",
                "write",
                Some(digest.to_owned()),
                Some(DIGEST_B.to_owned()),
                1,
                2,
                AnchorResolution::Exact,
            )
            .expect_err("a digest that cannot compare equal is not a digest");
            assert!(error.detail.contains("hex"), "detail: {}", error.detail);
        }
    }

    #[test]
    fn an_entry_with_no_path_is_refused() {
        let error = PathReceipt::mkdir("   ").expect_err("a receipt with no path names nothing");
        assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
    }

    #[test]
    fn a_receipt_whose_plan_digest_is_missing_never_verifies() {
        let mut malformed = input(vec![written("src/a.rs")]);
        malformed.plan_sha256 = String::new();
        let receipt = MutationReceipt::seal(malformed, MutationReceipt::GENESIS);
        assert!(!receipt.verify_self(), "a receipt that cannot name its plan is not evidence");
        let error = ReceiptChain::verify(&[receipt]).expect_err("must refuse");
        assert!(error.detail.contains("planSha256"), "detail: {}", error.detail);
    }

    #[test]
    fn a_struct_literal_entry_that_skipped_the_constructor_fails_verification() {
        let smuggled = PathReceipt {
            path: "src/a.rs".to_owned(),
            action: "obliterate".to_owned(),
            before_sha256: Some(DIGEST_A.to_owned()),
            after_sha256: None,
            bytes_before: 1,
            bytes_after: 0,
            resolution: AnchorResolution::NotApplicable,
        };
        assert!(!smuggled.is_well_formed());
        let receipt = MutationReceipt::seal(input(vec![smuggled]), MutationReceipt::GENESIS);
        assert!(!receipt.verify_self());
        let error = ReceiptChain::verify(&[receipt]).expect_err("must refuse");
        assert!(error.detail.contains("path 0"), "the break names the entry: {}", error.detail);
    }

    #[test]
    fn a_summary_that_looks_like_json_cannot_forge_another_field() {
        // The canonical form is built by a JSON serializer, not by
        // concatenation, so a summary full of quotes and braces is data.
        let mut crafted = input(vec![written("src/a.rs")]);
        crafted.summary = "x\", \"root\": \"/elsewhere\", \"summary\": \"x".to_owned();
        let forged = MutationReceipt::seal(crafted, MutationReceipt::GENESIS);
        assert!(forged.verify_self());
        assert_eq!(forged.root, "/work/fixture");
        assert_ne!(forged.sha256, sealed().sha256);
    }

    #[test]
    fn two_receipts_differing_only_in_time_seal_differently() {
        let early =
            MutationReceipt::seal(input(vec![written("src/a.rs")]), MutationReceipt::GENESIS);
        let mut later_input = input(vec![written("src/a.rs")]);
        later_input.at_ms += 1;
        let later = MutationReceipt::seal(later_input, MutationReceipt::GENESIS);
        assert_ne!(early.sha256, later.sha256);
    }

    #[test]
    fn a_negative_timestamp_is_carried_rather_than_rejected() {
        // The clock belongs to the caller. A pre-epoch or skewed clock is a
        // fact about the machine, not a reason to refuse to record what
        // happened on it.
        let mut before_epoch = input(vec![written("src/a.rs")]);
        before_epoch.at_ms = -1;
        let receipt = MutationReceipt::seal(before_epoch, MutationReceipt::GENESIS);
        assert!(receipt.verify_self());
        assert_eq!(receipt.at_ms, -1);
    }

    #[test]
    fn an_empty_chain_reports_genesis_and_grows_as_it_is_appended_to() {
        let mut chain = ReceiptChain::new();
        assert!(chain.is_empty());
        assert_eq!(chain.len(), 0);
        assert_eq!(chain.head(), MutationReceipt::GENESIS);
        assert_eq!(chain, ReceiptChain::default());

        let first = chain.append(input(vec![written("src/a.rs")]));
        assert_eq!(chain.head(), first.sha256);
        assert_eq!(chain.len(), 1);
        assert!(!chain.is_empty());

        let second = chain.append(input(vec![written("src/b.rs")]));
        assert_eq!(second.prev_sha256, first.sha256);
        assert_eq!(chain.head(), second.sha256);
        ReceiptChain::verify(&[first, second]).expect("appended chain verifies");
    }

    #[test]
    fn a_resumed_chain_continues_instead_of_starting_a_second_one() {
        let first = chain_of(1);
        let mut resumed =
            ReceiptChain::resume(first[0].sha256.clone(), 1).expect("a real digest resumes");
        assert_eq!(resumed.len(), 1);
        assert!(!resumed.is_empty());
        let second = resumed.append(input(vec![written("src/b.rs")]));
        assert!(second.verify_follows(&first[0]));
        ReceiptChain::verify(&[first[0].clone(), second]).expect("the resumed chain is one chain");
    }

    #[test]
    fn resuming_from_something_that_is_not_a_digest_is_refused() {
        let error = ReceiptChain::resume("head", 3).expect_err("a head must be a digest");
        assert_eq!(error.code, WorkspaceErrorCode::ReceiptInvalid);
    }

    #[test]
    fn touched_counts_every_path_in_the_batch() {
        let receipt = MutationReceipt::seal(
            input(vec![
                written("src/a.rs"),
                PathReceipt::create("src/b.rs", DIGEST_B, 3).expect("valid"),
                PathReceipt::delete("src/c.rs", DIGEST_C, 4).expect("valid"),
                PathReceipt::mkdir("src/d").expect("valid"),
            ]),
            MutationReceipt::GENESIS,
        );
        assert_eq!(receipt.touched(), 4);
        assert!(receipt.verify_self());
        let actions: Vec<&str> = receipt.paths.iter().map(|entry| entry.action.as_str()).collect();
        assert_eq!(actions, vec!["write", "create", "delete", "mkdir"]);
    }

    #[test]
    fn a_batch_that_touched_nothing_is_still_a_receipt() {
        // A dry run or a batch every edit of which was a no-op still produced a
        // decision, and the chain must record that it happened.
        let receipt = MutationReceipt::seal(input(Vec::new()), MutationReceipt::GENESIS);
        assert_eq!(receipt.touched(), 0);
        assert!(receipt.verify_self());
    }
}

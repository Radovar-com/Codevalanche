//! The request vocabulary.
//!
//! One enum, tagged by `type`, carrying only wire-shaped data. Product policy
//! that a kernel needs — the path policy, the mutation options, the encoding
//! conventions — travels as an explicit field on the request, because the
//! alternative is a host that carries a copy of the product's rules and drifts
//! from them.
//!
//! Requests that could return an unbounded amount of data carry an explicit
//! `max_*` field. A caller that does not set one gets the documented default,
//! and the response always reports whether the cap was reached — a truncated
//! answer that looks complete is the failure mode this design exists to avoid.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// A caller-supplied correlation id.
///
/// Monotonic per session by convention, but the host does not require it: the
/// host echoes whatever it was given, so a client that multiplexes can use any
/// scheme it can match on. What the host *does* require is that the id is
/// short and printable, because it appears in refusals and logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RequestId(pub u64);

impl std::fmt::Display for RequestId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// Diff presentation options, mirrored on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireDiffPresentation {
    pub context_lines: usize,
    pub ignore_trailing_whitespace: bool,
    pub ignore_whitespace_runs: bool,
    pub ignore_ascii_case: bool,
    /// Patience anchors on unique lines, which keeps a moved block whole.
    /// Myers produces the shortest script. Neither is more correct; they answer
    /// different questions, and the caller picks.
    pub patience: bool,
}

impl Default for WireDiffPresentation {
    fn default() -> Self {
        Self {
            context_lines: 3,
            ignore_trailing_whitespace: false,
            ignore_whitespace_runs: false,
            ignore_ascii_case: false,
            patience: false,
        }
    }
}

/// How a search should interpret its needle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WireNeedle {
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    Literal {
        text: String,
        /// Fold case before comparing, the way the product's search does.
        ///
        /// Defaulted rather than required so an existing caller keeps its exact
        /// present behaviour: a search that silently became case-insensitive
        /// would return more results than the caller asked for, and "more" is
        /// the direction in which a rename touches an identifier it should not.
        #[serde(default)]
        case_insensitive: bool,
    },
    /// Bounded regex: no lookaround, no backreferences, step-capped.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    Regex { pattern: String, case_insensitive: bool, multi_line: bool },
}

/// One already-authorized conversation message supplied for whole-body search.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireConversationSearchMessage {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub created_at: String,
    pub title: String,
    pub body: String,
}

/// serde needs a function for a non-false boolean default.
fn default_true() -> bool {
    true
}

/// One edit the caller has ALREADY applied to its in-memory copy of a file.
///
/// The patch engine resolves twice. The second pass re-resolves each planned
/// edit against the PARTIALLY EDITED document, because an edit that relocates
/// against text an earlier edit in the same batch just wrote is an edit nobody
/// reviewed. That document has never been on disk, so it cannot be named — and
/// shipping it put it back inside a 1 MiB protocol frame, which made a patch to
/// any file over the cap resolve on the first pass and refuse on the second.
///
/// So the caller names the file and states the edits it has already made. The
/// host reads the file, verifies `expected_sha256` against those ORIGINAL bytes,
/// applies these splices in order, and runs the ladder on the result. The frame
/// carries the splices, never the document.
///
/// ## Coordinates
///
/// `utf16_start` and `utf16_end` are UTF-16 CODE UNIT offsets, into the document
/// as it stood at the moment this splice was applied — not into the file on
/// disk, and not in bytes. That is not a preference: the caller splices with
/// `String.prototype.slice`, which indexes UTF-16 code units, and it takes these
/// numbers from the `utf16Start`/`utf16End` this host returned. The ladder
/// indexes `&str` by bytes, and the two disagree at every non-ASCII character —
/// a stabilization suite measured 5,100 such cases in this repository. A splice
/// applied at a byte offset read as a UTF-16 one produces valid-looking text
/// that nothing downstream can detect, so the conversion is done HERE, once,
/// against the string each splice actually addresses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
// `deny_unknown_fields` because a misspelled member of this struct would
// otherwise be dropped in silence, and a dropped splice is a resolution against
// a document the caller is not holding.
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PriorSplice {
    /// Start offset in UTF-16 code units.
    pub utf16_start: usize,
    /// End offset in UTF-16 code units.
    pub utf16_end: usize,
    /// What the caller put there.
    pub replacement: String,
}

/// One caller-checked edit against an in-memory UTF-8 document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireTextEdit {
    /// UTF-8 byte offsets into the original `subject`.
    pub start: usize,
    pub end: usize,
    /// Bytes the caller believes occupy `start..end` in that original subject.
    pub expected: String,
    pub replacement: String,
}

/// One old prefix-cache slot the native transaction is authorized to remove.
///
/// Every fact stays bound to the filename. Parallel filename/identity/digest
/// arrays permit a reordered element to authorize deletion of different bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WirePrefixCacheDeleteTarget {
    pub filename: String,
    pub identity_sha256: String,
    pub size_bytes: u64,
    pub sha256: String,
}

/// Closed, dormant multi-effect prefix-cache publication request.
///
/// The canonical `requestSha256` is deliberately NOT a member. Sender and
/// receiver compute it after strict parsing from `serde_json::to_vec` of the
/// complete [`HostRequest`], then carry it in the outer borrow offer/commit.
/// Including the digest here would make the request hash self-referential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireLocalPrefixCacheCommit {
    pub resource: String,
    pub operation_id: String,
    pub request_lease_id: String,
    pub request_lease_digest: String,
    pub cache_root: PathBuf,
    pub cache_root_identity_sha256: String,
    pub cache_namespace_sha256: String,
    pub slot_id: u32,
    pub affinity_sha256: String,
    pub slot_identity_before_sha256: Option<String>,
    pub pending_filename: String,
    pub final_filename: String,
    pub publication_id: String,
    pub save_bytes: u64,
    pub save_sha256: String,
    pub index_filename: String,
    pub index_pending_filename: String,
    pub index_before_sha256: Option<String>,
    pub index_after_sha256: String,
    pub index_document_base64: String,
    pub entry_count_after: u32,
    pub total_bytes_after: u64,
    pub delete_targets: Vec<WirePrefixCacheDeleteTarget>,
    pub max_entries: u32,
    pub file_upper_bound_bytes: u64,
    pub total_upper_bound_bytes: u64,
}

/// Durable custody references are scoped to one physical native writer instance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireAgentTurnCustodyBinding {
    pub generation: String,
    pub operation_id: String,
    pub run_id: String,
    pub request_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireAgentTurnCustodyRef {
    pub turn_id: String,
    pub binding: WireAgentTurnCustodyBinding,
    pub ticket: String,
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireAgentTurnCustodyProofToken {
    pub turn_id: String,
    pub proof_token: String,
}

/// Everything the host can be asked to do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
// rename_all_fields is load-bearing: rename_all renames the VARIANTS, not the
// fields inside them. Without it a struct variant serializes `max_matches` while the
// TypeScript client sends `maxMatches`, and the field silently arrives as its default --
// which for a cap means no cap at all. A live test caught exactly that.
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HostRequest {
    // --- text: pure computation, no authority -------------------------------
    /// Diff two in-memory documents.
    TextDiff {
        old: String,
        new: String,
        #[serde(default)]
        options: WireDiffPresentation,
    },
    /// Diff two documents and return the unified-diff text.
    TextFormatPatch {
        old_path: String,
        new_path: String,
        old: String,
        new: String,
        #[serde(default)]
        options: WireDiffPresentation,
    },
    /// Apply a unified diff to an in-memory document.
    TextApplyPatch {
        target: String,
        diff: String,
        #[serde(default)]
        max_fuzz_lines: usize,
        #[serde(default)]
        max_offset_lines: usize,
    },
    /// Search an in-memory document.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    TextSearch {
        subject: String,
        needle: WireNeedle,
        #[serde(default)]
        max_matches: Option<usize>,
        /// Keep only matches bounded by the incumbent ASCII word class.
        #[serde(default)]
        whole_word: bool,
    },
    /// Bounded read-only search over up to four in-memory subjects.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    TextSearchBatch {
        subjects: Vec<String>,
        needle: WireNeedle,
        max_matches: usize,
        #[serde(default)]
        whole_word: bool,
    },
    /// Apply an explicit batch of byte-addressed edits to an in-memory document.
    TextApplyEdits { subject: String, edits: Vec<WireTextEdit> },
    /// Resolve which region of a document an agent's `oldString` addresses.
    ///
    /// Distinct from [`Self::TextReplace`] because the patch engine's ladder is
    /// not the replace kernel's: it has a CRLF-recovery rung, it refuses a match
    /// that begins inside a line's indentation, and it has no similarity rung.
    /// Folding the two would change which edits the product accepts.
    TextResolvePatchTarget {
        subject: String,
        old_string: String,
        new_string: String,
        /// Rung one only. The patch engine re-resolves each planned edit against
        /// the partially-edited document immediately before splicing, and that
        /// second look must be byte-exact — an edit that relocates against text
        /// an earlier edit in the same batch just wrote is an edit nobody
        /// reviewed.
        #[serde(default)]
        exact_only: bool,
    },
    /// The same resolution, against a file the HOST reads instead of a document
    /// the caller ships.
    ///
    /// Identical ladder, identical answer, different transport.
    /// [`Self::TextResolvePatchTarget`] puts the whole document in one protocol
    /// frame and the frame cap is 1 MiB, so a document over it was not slow on
    /// this kernel — it was unresolvable. The product's own suite proves that
    /// with a 1,048,750-byte frame. Naming the file keeps the request a few
    /// hundred bytes whatever the document weighs.
    ///
    /// This is a *read*, not text compute, and `required_capability` says so.
    ///
    /// `expected_sha256` is required, and is not a nicety. The caller splices
    /// the offsets this returns into a string it already holds; if the host
    /// resolved against different bytes, the offsets would still be well-formed
    /// and still land somewhere, and the splice would quietly rewrite the wrong
    /// region. Stating the digest turns all three ways that can happen — the
    /// file changed under the caller, the path resolved elsewhere through a
    /// symlink planted inside the root, the two sides decoded differently —
    /// into one refusal instead of one plausible corruption.
    TextResolvePatchTargetInFile {
        root: PathBuf,
        path: String,
        /// SHA-256, lowercase hex, of the UTF-8 bytes of the document the
        /// caller believes is at `path` — the file as it is ON DISK, before any
        /// of `prior_splices` is applied.
        expected_sha256: String,
        /// Edits the caller has already applied in memory, in the order it
        /// applied them. See [`PriorSplice`].
        ///
        /// Defaulted, and that default is the one genuinely dangerous thing in
        /// this file: serde drops an unknown field in silence, so a host built
        /// before this existed reads a request carrying splices, ignores them,
        /// resolves against the ORIGINAL file, and ANSWERS. A wrong answer where
        /// there used to be a refusal is worse than the refusal. The response
        /// therefore ECHOES how many splices were applied and the digest of the
        /// document the ladder actually ran on, and the client refuses when it
        /// sent splices and the reply does not confirm them. An old host emits
        /// neither field, so it fails closed.
        #[serde(default)]
        prior_splices: Vec<PriorSplice>,
        old_string: String,
        new_string: String,
        /// Rung one only, exactly as on [`Self::TextResolvePatchTarget`].
        #[serde(default)]
        exact_only: bool,
    },
    /// Plan and perform a replacement in an in-memory document.
    TextReplace {
        subject: String,
        needle: WireNeedle,
        replacement: String,
        /// `"first"`, `"last"`, `"all"`, `"onlyOne"`, or `"nth:<n>"`.
        occurrence: String,
        #[serde(default)]
        preview_only: bool,
    },

    AiUsageRead { input: serde_json::Value },
    UsageProfileRead { input: serde_json::Value },
    ModelsCatalog { input: serde_json::Value },
    DesktopReleaseHistoryRead { input: serde_json::Value },

    /// Health response using the process-owned journal readiness snapshot.
    DesktopHealthRead { now: String, agent_journal: String },
    /// Fixed live visual document and its response isolation headers.
    DesktopVisualFrameRead {},

    /// Resolve the complete desktop feature-flag response for this authority.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopFeatureFlagsRead {
        flags_path: Option<PathBuf>,
        environment_override: Option<String>,
        remotely_disabled: bool,
    },
    /// Validate and atomically update desktop feature flags from the raw JSON body.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopFeatureFlagsWrite {
        flags_path: Option<PathBuf>,
        environment_override: Option<String>,
        remotely_disabled: bool,
        body: String,
    },
    /// Read the first available notices asset in the caller's ordered locations.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopThirdPartyNoticesRead {
        cwd: PathBuf,
        #[serde(default)]
        packaged_resources_path: Option<String>,
    },

    /// Read-only archive catalog domain; Projects identity remains caller-authorized.
    DesktopArchiveConversations { input: serde_json::Value },
    /// Discover terminal shells using only explicit detector inputs.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopTerminalShellsRead {
        platform: String,
        cwd: PathBuf,
        environment: Vec<(String, Vec<u16>)>,
    },
    /// Read and summarize the boot timeline using the shared lifecycle signal.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopBootTimeline { request: serde_json::Value },
    /// Scan or clean the existing desktop housekeeping categories.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopDiskCleanup { request: serde_json::Value },

    /// Collect, redact and archive a diagnostic pack for the shared session authority.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopDiagnosticPack { request: serde_json::Value },

    /// Load the complete Studio UI state for an already-authorized tenant and user.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    StudioAppUiStateRead {
        tenant_root: PathBuf,
        tenant_id_units: Vec<u16>,
        user_id_units: Vec<u16>,
        now: String,
        /// Opt in to the session's compact HTTP-success frame. Older hosts ignore it.
        #[serde(default)]
        raw_response: bool,
    },
    /// Validate and atomically patch Studio UI state, preserving the raw JSON body.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    StudioAppUiStateWrite {
        tenant_root: PathBuf,
        tenant_id_units: Vec<u16>,
        user_id_units: Vec<u16>,
        now: String,
        body: String,
        /// Opt in to the session's compact HTTP-success frame. Errors stay ordinary.
        #[serde(default)]
        raw_response: bool,
        /// Path policy is resolved by the authorized caller, but validation of
        /// the request body must precede a path-policy refusal.
        #[serde(default)]
        path_resolution_error: Option<String>,
        /// Node accepts this path for reads and preparation, then its existing
        /// atomic writer refuses the ill-formed UTF-16 wire path.
        #[serde(default)]
        write_path_encoding_invalid: bool,
    },

    // --- workspace: reads under a root --------------------------------------
    /// Read one file as text, reporting the encoding conventions found.
    WorkspaceRead { root: PathBuf, path: String },
    /// Metadata and digest for one path, without reading its content.
    WorkspaceStat { root: PathBuf, path: String },
    /// Resolve a mutation batch into a plan without touching anything.
    ///
    /// `batch` and `policy` are passed as opaque JSON and parsed by the
    /// dispatcher into the kernel's own types. Keeping them opaque here is what
    /// lets the kernel's internal shapes change without breaking this file.
    WorkspacePlan {
        root: PathBuf,
        batch: serde_json::Value,
        #[serde(default)]
        policy: Option<serde_json::Value>,
    },
    /// Evaluate a path policy against a list of paths, returning every verdict.
    WorkspaceEvaluatePolicy {
        policy: serde_json::Value,
        paths: Vec<String>,
        /// `"read"` or `"write"`.
        access: String,
    },

    // --- workspace: mutations ----------------------------------------------
    /// Plan and apply a mutation batch as one all-or-nothing transaction.
    WorkspaceApply { root: PathBuf, batch: serde_json::Value, now_ms: i64 },
    /// Run restart recovery over the durable-write state directory.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] WorkspaceRecover { root: PathBuf, state_dir: PathBuf, now_ms: i64 },
    /// Capture, finish, restore, recover or sweep an externally-written agent turn.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    WorkspaceTurn {
        root: PathBuf,
        state_base: PathBuf,
        action: String,
        #[serde(default)] turn_id: Option<String>,
        #[serde(default)] previous_id: Option<String>,
        #[serde(default)] owner_pid: Option<u32>,
        #[serde(default)] owner_birth: String,
        #[serde(default)] recovery_requires_containment: bool,
        #[serde(default)] custody_refs: Vec<WireAgentTurnCustodyRef>,
        #[serde(default)] custody_proofs: Vec<WireAgentTurnCustodyProofToken>,
        #[serde(default)] dead_owner_pids: Vec<u32>,
        now_ms: i64,
    },
    /// Atomically publish one already-authorized file payload.
    ///
    /// This is mechanism, not product authority: the caller has already
    /// selected the absolute target. The host stages beside that target,
    /// revalidates every existing path component and syncs the parent after
    /// rename. `encoding` is exactly `"utf8"` or `"base64"`.
    FsBorrowOffer { offer: serde_json::Value },
    /// Consume one accepted borrowed guard and execute its bound atomic write.
    /// `request_sha256` must exactly match the digest in the accepted offer;
    /// exact retries replay the native receipt and changed retries refuse.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] FsBorrowCommit { operation_id: String, request_sha256: String },
    /// Publish one local prefix-cache transaction while the receiver retains
    /// the complete identity-bound handle set. This vocabulary is dormant
    /// until the native receiver and product admission gate are connected.
    FsLocalPrefixCacheCommit(WireLocalPrefixCacheCommit),
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] FsWriteAtomic {
        path: PathBuf,
        content: String,
        encoding: String,
        /// Test-only crash seam. Production hosts refuse this flag; under
        /// `NODE_ENV=test` the staged, synced payload is intentionally left
        /// unpublished so the caller can hard-exit and exercise recovery.
        #[serde(default)]
        retain_staging: bool,
    },
    /// Remove only stale staging files from the two atomic-publication temp
    /// families. Traversal never follows links or Windows reparse points.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] FsSweepAtomicTemps { root: PathBuf, stale_before_ms: i64 },
    /// One non-blocking attempt to acquire the existing `proper-lockfile`
    /// directory protocol. Busy is a result; malformed or compromised state is
    /// a refusal. Waiting and AbortSignal ownership stay with the caller.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] FsLockTryAcquire { path: PathBuf, stale_ms: u64, now_ms: i64 },
    /// Refresh one host-owned lease. The opaque id is minted by this host and
    /// cannot be reconstructed from the path.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] FsLockHeartbeat { lease_id: String, now_ms: i64 },
    /// Release exactly one host-owned lease.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] FsLockRelease { lease_id: String },

    // --- OS inspection -----------------------------------------------------
    /// Discover and version one external CLI. The payload contains only the
    /// non-secret environment projection and the runtime resolver's answer;
    /// provider authentication never enters this request.
    CliQualify { input: serde_json::Value },

    // --- index --------------------------------------------------------------
    /// Walk the root, honouring ignore rules, and return the catalog.
    IndexWalk {
        root: PathBuf,
        #[serde(default)]
        ignore: Vec<String>,
        #[serde(default)]
        max_entries: Option<usize>,
        /// Compute a content digest for every file.
        ///
        /// Defaults to true, which is what a staleness check needs. A caller
        /// that wants only the shape of the tree — path, size, depth — should
        /// turn it off: hashing reads every byte, and on a 25 MB corpus that is
        /// the difference between a walk that beats the TypeScript one and a
        /// walk that loses to it several times over.
        #[serde(default = "default_true")]
        hash_content: bool,
    },
    /// Refresh an existing catalog, returning only what changed.
    IndexRefresh { root: PathBuf, catalog: serde_json::Value },
    /// Search across files.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] IndexGrep {
        root: PathBuf,
        needle: WireNeedle,
        #[serde(default)]
        include: Vec<String>,
        #[serde(default)]
        exclude: Vec<String>,
        #[serde(default)]
        max_matches: Option<usize>,
        #[serde(default)]
        max_matches_per_file: Option<usize>,
        /// Keep only matches that stand alone as a word.
        #[serde(default)]
        whole_word: bool,
        /// Apply the workspace's own `.gitignore` / `.ignore` / `.creatorignore`.
        ///
        /// Defaulted OFF because the TypeScript search this replaces cannot read
        /// them at all. Switching it on silently would mean the two
        /// implementations are looking at different workspaces, and every parity
        /// measurement between them would be measuring the wrong thing.
        #[serde(default)]
        use_workspace_ignore_files: bool,
    },
    /// Which files contain a needle, with NO match caps.
    ///
    /// Distinct from `IndexGrep` because grep caps matches, and a pre-pass that
    /// hands its file list on as the definitive set cannot tolerate a cap it
    /// cannot see. Shipped once with grep behind it, this path returned 10 of
    /// 900 matching files.
    IndexCandidates {
        root: PathBuf,
        needle: WireNeedle,
        #[serde(default)]
        include: Vec<String>,
        #[serde(default)]
        exclude: Vec<String>,
        #[serde(default)]
        whole_word: bool,
        #[serde(default)]
        use_workspace_ignore_files: bool,
    },
    /// Search the bounded persisted-conversation ledger supplied by the
    /// authorized TypeScript adapter. Rust owns matching, snippets, ordering,
    /// and pagination; tenant and workspace authorization stay at the route.
    IndexConversationSearch {
        messages: Vec<WireConversationSearchMessage>,
        query: String,
        offset: usize,
        limit: usize,
    },
    /// Extract symbols from one file or from the whole catalog.
    IndexSymbols {
        root: PathBuf,
        #[serde(default)]
        path: Option<String>,
    },
}

impl HostRequest {
    /// A short stable label for logs and refusals.
    pub const fn label(&self) -> &'static str {
        match self {
            Self::TextDiff { .. } => "text.diff",
            Self::TextFormatPatch { .. } => "text.formatPatch",
            Self::TextApplyPatch { .. } => "text.applyPatch",
            Self::TextSearch { .. } => "text.search",
            Self::TextSearchBatch { .. } => "text.searchBatch",
            Self::TextApplyEdits { .. } => "text.applyEdits",
            Self::TextResolvePatchTarget { .. } => "text.resolvePatchTarget",
            Self::TextResolvePatchTargetInFile { .. } => "text.resolvePatchTargetInFile",
            Self::TextReplace { .. } => "text.replace",
            Self::AiUsageRead { .. } => "aiUsage.read",
            Self::UsageProfileRead { .. } => "usageProfile.read",
            Self::ModelsCatalog { .. } => "modelsCatalog.compute",
            Self::DesktopReleaseHistoryRead { .. } => "desktopReleaseHistory.read",
            Self::DesktopHealthRead { .. } => "desktopHealth.read",
            Self::DesktopVisualFrameRead { .. } => "desktopVisualFrame.read",
            Self::DesktopFeatureFlagsRead { .. } => "desktopFeatureFlags.read",
            Self::DesktopFeatureFlagsWrite { .. } => "desktopFeatureFlags.write",
            Self::DesktopThirdPartyNoticesRead { .. } => "desktopThirdPartyNotices.read",
            Self::DesktopArchiveConversations { .. } => "desktopArchiveConversations.read",
            Self::DesktopTerminalShellsRead { .. } => "desktopTerminalShells.read",
            Self::DesktopBootTimeline { .. } => "desktopBootTimeline",
            Self::DesktopDiskCleanup { .. } => "desktopDiskCleanup",
            Self::DesktopDiagnosticPack { .. } => "desktopDiagnosticPack",
            Self::StudioAppUiStateRead { .. } => "studioAppUiState.read",
            Self::StudioAppUiStateWrite { .. } => "studioAppUiState.write",
            Self::WorkspaceRead { .. } => "workspace.read",
            Self::WorkspaceStat { .. } => "workspace.stat",
            Self::WorkspacePlan { .. } => "workspace.plan",
            Self::WorkspaceEvaluatePolicy { .. } => "workspace.evaluatePolicy",
            Self::WorkspaceApply { .. } => "workspace.apply",
            Self::WorkspaceRecover { .. } => "workspace.recover",
            Self::WorkspaceTurn { .. } => "workspace.turn",
            Self::FsBorrowOffer { .. } => "fs.borrowOffer",
            Self::FsBorrowCommit { .. } => "fs.borrowCommit",
            Self::FsLocalPrefixCacheCommit(_) => "fs.localPrefixCacheCommit",
            Self::FsWriteAtomic { .. } => "fs.writeAtomic",
            Self::FsSweepAtomicTemps { .. } => "fs.sweepAtomicTemps",
            Self::FsLockTryAcquire { .. } => "fs.lockTryAcquire",
            Self::FsLockHeartbeat { .. } => "fs.lockHeartbeat",
            Self::FsLockRelease { .. } => "fs.lockRelease",
            Self::CliQualify { .. } => "cli.qualify",
            Self::IndexWalk { .. } => "index.walk",
            Self::IndexRefresh { .. } => "index.refresh",
            Self::IndexGrep { .. } => "index.grep",
            Self::IndexCandidates { .. } => "index.candidates",
            Self::IndexConversationSearch { .. } => "index.conversationSearch",
            Self::IndexSymbols { .. } => "index.symbols",
        }
    }

    /// True when performing this request can change something outside the
    /// process. Used for the host's audit line.
    pub const fn is_mutating(&self) -> bool {
        matches!(
            self,
            Self::WorkspaceApply { .. }
                | Self::StudioAppUiStateWrite { .. }
                | Self::DesktopFeatureFlagsWrite { .. }
                | Self::DesktopDiskCleanup { .. }
                | Self::DesktopDiagnosticPack { .. }
                | Self::WorkspaceRecover { .. }
                | Self::WorkspaceTurn { .. }
                | Self::FsBorrowOffer { .. }
                | Self::FsBorrowCommit { .. }
                | Self::FsLocalPrefixCacheCommit(_)
                | Self::FsWriteAtomic { .. }
                | Self::FsSweepAtomicTemps { .. }
                | Self::FsLockTryAcquire { .. }
                | Self::FsLockHeartbeat { .. }
                | Self::FsLockRelease { .. }
        )
    }
}

/// A request on the wire.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRequestFrame {
    pub id: RequestId,
    #[serde(flatten)]
    pub request: HostRequest,
}

#[cfg(test)]
#[path = "request_tests.rs"]
mod tests;

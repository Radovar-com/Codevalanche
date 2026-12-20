//! The response vocabulary.
//!
//! Two shapes only: a typed result, or a typed refusal. There is no third state
//! and in particular no "succeeded with warnings" — a caller that has to read
//! prose to find out whether its edit landed will eventually not read it.
//!
//! Every result that could have been truncated says so in a boolean the caller
//! must handle. That is the single most important convention in this file: a
//! search that hit its cap and a search that found everything are different
//! answers, and a wire format that renders them identically turns "replace all
//! occurrences" into "replace some occurrences".
//!
//! A boolean is not enough on its own, because a result can be short for a
//! reason no budget explains: a directory the walk could not open produces a
//! complete-looking answer with a hole in it. So the enumerating shapes carry
//! the per-path refusals beside the flag, and a caller that needs an exhaustive
//! answer refuses on both.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::request::RequestId;

/// A typed refusal.
///
/// `code` is the kernel's own code string, forwarded verbatim — `no_match`,
/// `path_refused`, `lock_busy`, and so on. The host does not remap them into a
/// second vocabulary, because two vocabularies for the same failure is how a
/// client ends up handling one spelling and missing the other.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireError {
    /// The kernel that refused: `"text"`, `"workspace"`, `"fs"`, `"index"`,
    /// `"durable"`, or `"host"`.
    pub kernel: String,
    pub code: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// True when the caller could plausibly succeed by changing the request.
    pub caller_fixable: bool,
}

impl WireError {
    pub fn new(kernel: &str, code: &str, detail: impl Into<String>, caller_fixable: bool) -> Self {
        Self {
            kernel: kernel.to_owned(),
            code: code.to_owned(),
            detail: detail.into(),
            path: None,
            caller_fixable,
        }
    }

    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    /// The refusal for a request whose `type` this build does not know.
    ///
    /// Deliberately not fatal to the session: a newer client talking to an
    /// older host should lose the one call, not the connection.
    pub fn unknown_request(label: &str) -> Self {
        Self::new("host", "unknown_request", format!("this host does not implement {label}"), true)
    }

    /// The refusal for a request the session was not granted.
    pub fn capability_not_granted(capability: &str, label: &str) -> Self {
        Self::new(
            "host",
            "capability_not_granted",
            format!(
                "{label} requires the {capability} capability, which this session was not granted"
            ),
            false,
        )
    }

    /// The refusal for a payload that did not parse into the kernel's own type.
    pub fn malformed_payload(field: &str, detail: impl Into<String>) -> Self {
        Self::new("host", "malformed_payload", format!("{field}: {}", detail.into()), true)
    }
}

/// One match, on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireMatch {
    /// Byte offset of the match in the decoded document.
    ///
    /// Bytes, not JavaScript string indices. The distinction is invisible on
    /// ASCII and load-bearing everywhere else, which is why `utf16Start` exists
    /// beside it rather than instead of it.
    pub start: usize,
    /// Byte offset one past the match.
    pub end: usize,
    /// 1-based line of the match start.
    pub line: usize,
    /// 1-based column in Unicode scalar values.
    pub column: usize,
    /// `start` in UTF-16 code units — a JavaScript string index.
    ///
    /// The reason this crosses the wire at all: the consumer is TypeScript, and
    /// the product's search-replace splices edits at string indices. A byte
    /// offset used as a string index lands in the wrong place on any line with
    /// a non-ASCII character, and the result is a corrupted file rather than a
    /// wrong search result. Carrying both sets means neither side has to guess
    /// which one it was handed.
    pub utf16_start: usize,
    /// `end` in UTF-16 code units.
    pub utf16_end: usize,
    /// `column` in UTF-16 code units, 1-based. Differs from `column` only where
    /// astral characters precede the match on its line.
    pub utf16_column: usize,
    /// The matched text, truncated to 400 bytes so one pathological match
    /// cannot dominate a response.
    pub text: String,
}

/// One file's matches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireFileMatches {
    pub path: String,
    pub matches: Vec<WireMatch>,
    /// True when this file had more matches than the per-file cap.
    pub truncated: bool,
}

/// One catalog entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireFileEntry {
    pub path: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub is_dir: bool,
    /// The walk saw a symlink, junction, or other reparse point here and did
    /// not follow it.
    ///
    /// Always serialized, never elided, and that is the point of the field. An
    /// unfollowed link is cataloged with `is_dir` false whatever it points at,
    /// so without this flag a link to a directory arrives indistinguishable
    /// from a real file — with a size and mtime that describe the link rather
    /// than its target. Consumers that mirror a traversal which skips links
    /// (the TypeScript workspace inventory does) would otherwise silently gain
    /// entries the incumbent never produced.
    ///
    /// The kernel still reports the link rather than hiding it: describing the
    /// tree is this crate's job, and deciding what a link means is the
    /// caller's.
    pub is_link: bool,
}

/// One extracted symbol.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireSymbol {
    pub path: String,
    pub name: String,
    /// `"function"`, `"class"`, `"struct"`, `"const"`, `"type"`, `"other"`.
    pub kind: String,
    pub line: usize,
}

/// One file a pass declined to answer for, and why.
///
/// `reason` is a stable machine code — `invalid_utf8`, `read_failed`,
/// `path_invalid` — so a consumer branches on it instead of parsing prose.
/// `detail` is the kernel's own sentence, for a human reading a log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireUnscannedPath {
    pub path: String,
    pub reason: String,
    pub detail: String,
}

/// One conversation-message search hit with JavaScript-safe coordinates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WireConversationSearchHit {
    pub conversation_id: String,
    pub message_id: String,
    pub role: String,
    pub created_at: String,
    pub snippet: String,
    pub snippet_match_start: usize,
    pub snippet_match_length: usize,
}

/// Readback of the exact prefix-cache slot published by the native transaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WirePrefixCacheSaveReceipt {
    pub filename: String,
    pub bytes: u64,
    pub sha256: String,
}

/// Readback of the exact index document published by the native transaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WirePrefixCacheIndexReceipt {
    pub filename: String,
    pub before_sha256: Option<String>,
    pub after_sha256: String,
    pub entry_count_after: u32,
    pub total_bytes_after: u64,
    pub identity_after_sha256: String,
}

/// One identity-bound old slot deleted after durable index publication.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WirePrefixCacheDeletedTarget {
    pub filename: String,
    pub identity_sha256: String,
}

/// Correlated native observation for one committed local prefix-cache transaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireLocalPrefixCacheCommitted {
    pub resource: String,
    pub operation_id: String,
    pub request_sha256: String,
    pub request_lease_id: String,
    pub request_lease_digest: String,
    pub cache_root_identity_sha256: String,
    pub cache_namespace_sha256: String,
    pub slot_id: u32,
    pub slot_identity_before_sha256: Option<String>,
    pub slot_identity_after_sha256: String,
    pub save: WirePrefixCacheSaveReceipt,
    pub index: WirePrefixCacheIndexReceipt,
    pub deleted_targets: Vec<WirePrefixCacheDeletedTarget>,
    pub transaction_receipt_sha256: String,
    pub handles_retained_through_commit: bool,
    pub durable: bool,
    pub committed: bool,
}

/// Everything the host can answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[serde(tag = "result", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HostResponse {
    AiUsage { response: serde_json::Value },
    UsageProfile { response: serde_json::Value },
    ModelsCatalog { response: serde_json::Value },
    DesktopReleaseHistory { response: serde_json::Value },
    DesktopHealth { response: serde_json::Value },
    DesktopVisualFrame { response: serde_json::Value },
    /// Complete desktop feature-flag domain result, including its serialized JSON body.
    DesktopFeatureFlags { response: serde_json::Value },
    /// Notices bytes or the domain's unavailable result.
    DesktopThirdPartyNotices { response: serde_json::Value },
    /// Read-only archive catalog response or identity-resolution plan.
    DesktopArchiveConversations { response: serde_json::Value },
    /// Detected terminal shells for the caller platform.
    DesktopTerminalShells { response: serde_json::Value },
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopBootTimeline { response: serde_json::Value },
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopDiskCleanup { response: serde_json::Value },
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))]
    DesktopDiagnosticPack { response: serde_json::Value },
    /// HTTP-shaped Studio UI state result; bodyJson preserves JavaScript UTF-16 strings.
    StudioAppUiState { response: serde_json::Value },
    /// Snapshot receipts contain metadata only; blob contents never cross the transport.
    AgentTurn { action: String, payload: serde_json::Value },
    /// The receiver duplicated and validated the exact sender handles but has
    /// not performed the authorized content effect.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] BorrowAccepted {
        operation_id: String,
        pid: u32,
        birth: String,
        anchor_identity: String,
        request_sha256: String,
        protocol_sha256: String,
    },
    /// The one bound request reached a definitive native result. The boxed
    /// response is the incumbent fsWriteAtomic result, preserved for replay.
    BorrowCommitted {
        operation_id: String,
        request_sha256: String,
        receipt_sha256: String,
        response: Box<HostResponse>,
    },
    /// Multi-effect prefix-cache receipt nested inside `BorrowCommitted`.
    LocalPrefixCacheCommitted(WireLocalPrefixCacheCommitted),
    /// A line-level edit script plus its counts.
    Diff {
        ops: serde_json::Value,
        equal_lines: usize,
        inserted_lines: usize,
        deleted_lines: usize,
        /// True when the differ hit its edit-distance budget and returned a
        /// whole-file replacement instead of a minimal script.
        degraded: bool,
    },
    /// Unified diff text.
    Patch { diff: String, hunks: usize },
    /// The result of applying a patch.
    PatchApplied {
        text: String,
        applied: usize,
        rejected: usize,
        /// Per-hunk detail, so a partial failure names which hunk and why.
        applications: serde_json::Value,
    },
    /// Files containing a needle, with the completeness of the answer stated.
    CandidatePaths {
        paths: Vec<String>,
        files_searched: usize,
        files_skipped: usize,
        /// A budget stopped the pass. Never a match cap: this pass has none.
        truncated: bool,
        /// Files in scope that the pass could neither rule in nor rule out, each
        /// with the reason it could not.
        ///
        /// Separate from `errors` because the remedy is different, not because
        /// the wording is. Each entry NAMES a file, so a caller can read that
        /// one file itself and hold a complete answer again; `errors` says the
        /// answer is short by an amount nobody can enumerate, and the only
        /// honest response to that is refusal. Folding an undecodable file into
        /// `errors` once made a single latin1 file return no search results at
        /// all, for an entire workspace.
        #[serde(default)]
        unscanned: Vec<WireUnscannedPath>,
        /// Refusals that cannot be attributed to one named file. A caller that
        /// needs a complete answer refuses on a non-empty list rather than
        /// treating it as detail.
        errors: Vec<String>,
    },
    /// A stable page over all matching conversation messages.
    ConversationSearch {
        results: Vec<WireConversationSearchHit>,
        #[serde(skip_serializing_if = "Option::is_none")]
        next_offset: Option<usize>,
        total_matches: usize,
    },
    /// Matches in one in-memory subject.
    Matches { matches: Vec<WireMatch>, truncated: bool, steps: usize },
    /// The result of a replacement.
    Replaced { text: String, replaced: usize, truncated: bool, previews: serde_json::Value },
    /// Which region an agent's anchor addresses, in both coordinate systems.
    ///
    /// `status` is `"resolved"`, `"no_match"`, or `"multi_match"`; the offsets
    /// and text are present only on `"resolved"`. A refusal is carried here as a
    /// RESULT rather than as a [`WireError`] on purpose: "your anchor matched
    /// twice" is an ordinary answer the patch engine turns into a rejected edit
    /// with a retry hint, not a fault of the request.
    ///
    /// `applied_prior_splices` and `subject_sha256` are the ECHO, and they are
    /// the reason `prior_splices` can be an optional field on the request
    /// without being a hazard. serde drops an unknown field in silence: a host
    /// built before splices existed would read a request carrying them, ignore
    /// them, resolve against the file exactly as it sits on disk, and answer —
    /// with offsets that are in range, splice cleanly, and address the wrong
    /// region of a document that has moved underneath them. So this host states
    /// what it actually did: how many splices it applied, and the digest of the
    /// document the ladder ran on. A client that sent splices compares that
    /// digest against its own copy and refuses on any difference; an old host
    /// sends neither field, so the comparison finds `undefined` and the client
    /// fails closed instead of trusting a stale answer.
    ///
    /// Always present, never conditional. A field that appears only sometimes
    /// cannot distinguish "this host does not do splices" from "this host did
    /// none", and that distinction is the whole guard.
    PatchTarget {
        resolution: serde_json::Value,
        /// How many `priorSplices` this host applied before running the ladder.
        applied_prior_splices: usize,
        /// SHA-256, lowercase hex, of the UTF-8 bytes of the document the
        /// ladder actually ran on, splices included.
        subject_sha256: String,
    },
    /// A file's decoded content and the conventions it used.
    FileText { text: String, sha256: String, newline: String, bom: String, trailing_newline: bool },
    /// A path's metadata.
    FileStat {
        exists: bool,
        kind: String,
        size: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        modified_ms: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
    },
    /// A resolved mutation plan, not yet applied.
    Plan { plan: serde_json::Value },
    /// The outcome of applying a mutation batch.
    Applied { receipt: serde_json::Value, plan_sha256: String },
    /// Policy verdicts, one per requested path, in request order.
    PolicyVerdicts { decisions: serde_json::Value, refused: usize },
    /// The outcome of restart recovery.
    Recovered { report: serde_json::Value, clean: bool },
    /// One exact payload was durably published at its authorized target.
    AtomicWritten { bytes: usize },
    /// Test-only crash seam: the exact payload is synced beside the target but
    /// intentionally remains unpublished for restart recovery to sweep.
    AtomicStaged { bytes: usize },
    /// Absolute paths removed by one bounded atomic-temp sweep.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] AtomicTempsSwept { removed_paths: Vec<PathBuf> },
    /// The compatibility directory was acquired and is held by this host.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] LockAcquired { lease_id: String },
    /// A live or not-yet-stale compatibility holder remains in the way.
    LockBusy,
    /// The named lease refreshed its compatibility mtime.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] LockHeartbeat { lease_id: String },
    /// The named lease released its exact directory.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] LockReleased { lease_id: String },
    /// OS discovery/version qualification. Authentication is composed by the
    /// TypeScript provider authority after this receipt crosses the wire.
    CliQualification { qualification: serde_json::Value },
    /// A file catalog.
    Catalog {
        entries: Vec<WireFileEntry>,
        truncated: bool,
        total_bytes: u64,
        /// Per-path refusals from the walk that built this catalog.
        ///
        /// `truncated` reports one cause of a short catalog — the global entry
        /// budget — and these report the other. A directory that could not be
        /// listed, a child that could not be stat'ed, and a branch cut for
        /// depth each remove entries while leaving `truncated` false, so a
        /// caller that reads only the flag sees a shorter catalog and no reason
        /// to doubt it. Same treatment as `CandidatePaths::errors`, because it
        /// is the same walk underneath and two spellings of one fact is how a
        /// consumer ends up handling only the one it happened to meet first.
        errors: Vec<String>,
    },
    /// What changed since a prior catalog.
    CatalogDelta { added: Vec<WireFileEntry>, changed: Vec<WireFileEntry>, removed: Vec<String> },
    /// Matches across files.
    #[cfg_attr(feature = "contract-schema", schemars(rename_all = "camelCase"))] FileMatches { files: Vec<WireFileMatches>, total_matches: usize, truncated: bool },
    /// Extracted symbols.
    Symbols { symbols: Vec<WireSymbol>, truncated: bool },
    /// A slice of the durable log.
    Events { envelopes: serde_json::Value, next_sequence: u64, truncated_tail: bool },
    /// Durable store statistics.
    StoreStats { stats: serde_json::Value },
    /// Events were appended.
    Appended { sequences: Vec<u64>, head_digest: String },
    /// A checkpoint was recorded.
    Checkpointed { sequence: u64 },
}

impl HostResponse {
    /// True when the response reports an incomplete answer the caller must
    /// handle rather than treat as exhaustive.
    pub const fn is_truncated(&self) -> bool {
        match self {
            Self::Matches { truncated, .. }
            | Self::Replaced { truncated, .. }
            | Self::Catalog { truncated, .. }
            | Self::FileMatches { truncated, .. }
            | Self::Symbols { truncated, .. } => *truncated,
            Self::Diff { degraded, .. } => *degraded,
            Self::Events { truncated_tail, .. } => *truncated_tail,
            _ => false,
        }
    }
}

/// A response on the wire: the echoed id and either a result or a refusal.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseEnvelope {
    pub id: RequestId,
    #[serde(flatten)]
    pub outcome: ResponseOutcome,
}

/// Success or refusal. Never both, never neither.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ResponseOutcome {
    Ok {
        #[serde(flatten)]
        response: HostResponse,
    },
    Err {
        error: WireError,
    },
}

impl ResponseEnvelope {
    pub fn ok(id: RequestId, response: HostResponse) -> Self {
        Self { id, outcome: ResponseOutcome::Ok { response } }
    }

    pub fn err(id: RequestId, error: WireError) -> Self {
        Self { id, outcome: ResponseOutcome::Err { error } }
    }

    pub const fn is_ok(&self) -> bool {
        matches!(self.outcome, ResponseOutcome::Ok { .. })
    }
}

/// Truncates a matched fragment for transport, on a character boundary.
///
/// 400 bytes is enough to see what matched and short enough that a thousand
/// matches in one response stay under the frame budget. A match longer than
/// that is reported with a trailing ellipsis rather than silently clipped, so a
/// reader can tell the difference between a short match and a shortened one.
pub fn truncate_match_text(text: &str) -> String {
    const MAX: usize = 400;
    if text.len() <= MAX {
        return text.to_owned();
    }
    let mut end = MAX;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_migration_responses_preserve_complete_domain_payloads() {
        for (result, payload) in [
            ("desktopFeatureFlags", serde_json::json!({ "status": 200, "noStore": true, "bodyJson": "{\"text\":\"\\ud800\"}" })),
            ("desktopThirdPartyNotices", serde_json::json!({ "status": 200, "bodyBase64": "AP+AQQ==" })),
        ] {
            let wire = serde_json::json!({ "id": 124, "status": "ok", "result": result, "response": payload });
            let response: ResponseEnvelope = serde_json::from_value(wire.clone()).expect("known response");
            assert_eq!(serde_json::to_value(response).unwrap(), wire);
        }
    }

    #[test]
    fn a_success_envelope_flattens_status_and_result_into_one_object() {
        let envelope = ResponseEnvelope::ok(
            RequestId(3),
            HostResponse::Patch { diff: "--- a\n".into(), hunks: 1 },
        );
        let json = serde_json::to_string(&envelope).expect("serialize");
        assert!(json.contains("\"id\":3"), "{json}");
        assert!(json.contains("\"status\":\"ok\""), "{json}");
        assert!(json.contains("\"result\":\"patch\""), "{json}");
        let back: ResponseEnvelope = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, envelope);
        assert!(back.is_ok());
    }

    #[test]
    fn a_refusal_envelope_carries_the_kernel_code_verbatim() {
        let envelope = ResponseEnvelope::err(
            RequestId(4),
            WireError::new("workspace", "anchor_ambiguous", "matches 3 times", true)
                .with_path("src/a.rs"),
        );
        let json = serde_json::to_string(&envelope).expect("serialize");
        assert!(json.contains("\"status\":\"err\""), "{json}");
        assert!(json.contains("\"code\":\"anchor_ambiguous\""), "{json}");
        assert!(json.contains("\"callerFixable\":true"), "{json}");
        let back: ResponseEnvelope = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, envelope);
        assert!(!back.is_ok());
    }

    #[test]
    fn an_unknown_request_refusal_is_caller_fixable_and_names_the_label() {
        let error = WireError::unknown_request("workspace.obliterate");
        assert!(error.caller_fixable);
        assert_eq!(error.code, "unknown_request");
        assert!(error.detail.contains("workspace.obliterate"));
    }

    #[test]
    fn a_capability_refusal_is_not_caller_fixable() {
        let error = WireError::capability_not_granted("workspace_write", "workspace.apply");
        assert!(!error.caller_fixable, "a client cannot grant itself a capability");
        assert!(error.detail.contains("workspace_write"));
    }

    #[test]
    fn truncation_is_reported_for_every_capped_result_shape() {
        assert!(HostResponse::Matches { matches: vec![], truncated: true, steps: 0 }.is_truncated());
        assert!(HostResponse::Catalog {
            entries: vec![],
            truncated: true,
            total_bytes: 0,
            errors: vec![]
        }
        .is_truncated());
        assert!(HostResponse::FileMatches { files: vec![], total_matches: 0, truncated: true }
            .is_truncated());
        assert!(HostResponse::Symbols { symbols: vec![], truncated: true }.is_truncated());
        assert!(HostResponse::Diff {
            ops: serde_json::Value::Null,
            equal_lines: 0,
            inserted_lines: 0,
            deleted_lines: 0,
            degraded: true,
        }
        .is_truncated());
        assert!(!HostResponse::Patch { diff: String::new(), hunks: 0 }.is_truncated());
    }

    #[test]
    fn a_catalog_states_both_reasons_it_could_be_short_and_flags_every_link() {
        // Pinned by spelling, not only by round trip. The consumer is
        // TypeScript reading `isLink` and `errors` off the JSON, and a serde
        // attribute that stops renaming variant fields would leave the round
        // trip green while the reader silently sees `undefined` — which reads
        // as "not a link" and "no errors", the two answers this response exists
        // to prevent.
        let envelope = ResponseEnvelope::ok(
            RequestId(7),
            HostResponse::Catalog {
                entries: vec![WireFileEntry {
                    path: "vendor".into(),
                    size: 0,
                    modified_ms: None,
                    sha256: None,
                    is_dir: false,
                    is_link: true,
                }],
                truncated: false,
                total_bytes: 0,
                errors: vec!["locked: directory cannot be listed".into()],
            },
        );
        let json = serde_json::to_string(&envelope).expect("serialize");
        assert!(json.contains("\"isLink\":true"), "{json}");
        assert!(json.contains("\"isDir\":false"), "{json}");
        assert!(json.contains("\"totalBytes\":0"), "{json}");
        assert!(json.contains("\"errors\":[\"locked: directory cannot be listed\"]"), "{json}");
        // A short catalog with no budget spent is exactly the case the flag
        // alone cannot express.
        assert!(!envelope_response(&envelope).is_truncated());
    }

    fn envelope_response(envelope: &ResponseEnvelope) -> &HostResponse {
        match &envelope.outcome {
            ResponseOutcome::Ok { response } => response,
            ResponseOutcome::Err { error } => panic!("expected ok, got {error:?}"),
        }
    }

    #[test]
    fn match_text_truncation_lands_on_a_char_boundary() {
        let short = "hello";
        assert_eq!(truncate_match_text(short), short);

        let wide = "é".repeat(400); // 800 bytes
        let truncated = truncate_match_text(&wide);
        assert!(truncated.ends_with("..."));
        assert!(truncated.len() <= 403);
        // The critical property: it is still valid UTF-8 that round trips.
        let json = serde_json::to_string(&truncated).expect("serialize");
        let back: String = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, truncated);
    }

    #[test]
    fn every_response_variant_round_trips() {
        let responses = vec![
            HostResponse::Diff {
                ops: serde_json::json!([]),
                equal_lines: 1,
                inserted_lines: 2,
                deleted_lines: 3,
                degraded: false,
            },
            HostResponse::Patch { diff: "d".into(), hunks: 2 },
            HostResponse::PatchApplied {
                text: "t".into(),
                applied: 1,
                rejected: 0,
                applications: serde_json::json!([]),
            },
            HostResponse::Matches {
                matches: vec![WireMatch {
                    start: 0,
                    end: 1,
                    line: 1,
                    column: 1,
                    utf16_start: 0,
                    utf16_end: 1,
                    utf16_column: 1,
                    text: "a".into(),
                }],
                truncated: false,
                steps: 9,
            },
            HostResponse::Replaced {
                text: "t".into(),
                replaced: 1,
                truncated: false,
                previews: serde_json::json!([]),
            },
            HostResponse::FileText {
                text: "t".into(),
                sha256: "0".repeat(64),
                newline: "lf".into(),
                bom: "none".into(),
                trailing_newline: true,
            },
            HostResponse::FileStat {
                exists: true,
                kind: "file".into(),
                size: 4,
                modified_ms: Some(1),
                sha256: None,
            },
            HostResponse::Plan { plan: serde_json::json!({}) },
            HostResponse::Applied { receipt: serde_json::json!({}), plan_sha256: "1".repeat(64) },
            HostResponse::PolicyVerdicts { decisions: serde_json::json!([]), refused: 0 },
            HostResponse::Recovered { report: serde_json::json!({}), clean: true },
            HostResponse::BorrowAccepted {
                operation_id: "borrow-1".into(),
                pid: 1,
                birth: "2".into(),
                anchor_identity: "anchor".into(),
                request_sha256: "1".repeat(64),
                protocol_sha256: "2".repeat(64),
            },
            HostResponse::BorrowCommitted {
                operation_id: "borrow-1".into(),
                request_sha256: "1".repeat(64),
                receipt_sha256: "3".repeat(64),
                response: Box::new(HostResponse::AtomicWritten { bytes: 3 }),
            },
            HostResponse::LocalPrefixCacheCommitted(WireLocalPrefixCacheCommitted {
                resource: "local-prefix-cache".into(),
                operation_id: "cache-1".into(),
                request_sha256: "1".repeat(64),
                request_lease_id: "lease-1".into(),
                request_lease_digest: "2".repeat(64),
                cache_root_identity_sha256: "3".repeat(64),
                cache_namespace_sha256: "4".repeat(64),
                slot_id: 0,
                slot_identity_before_sha256: None,
                slot_identity_after_sha256: "5".repeat(64),
                save: WirePrefixCacheSaveReceipt {
                    filename: "affinity.publication.slot".into(),
                    bytes: 12,
                    sha256: "6".repeat(64),
                },
                index: WirePrefixCacheIndexReceipt {
                    filename: "index.json".into(),
                    before_sha256: None,
                    after_sha256: "7".repeat(64),
                    entry_count_after: 1,
                    total_bytes_after: 12,
                    identity_after_sha256: "8".repeat(64),
                },
                deleted_targets: vec![WirePrefixCacheDeletedTarget {
                    filename: "old.slot".into(),
                    identity_sha256: "9".repeat(64),
                }],
                transaction_receipt_sha256: "a".repeat(64),
                handles_retained_through_commit: true,
                durable: true,
                committed: true,
            }),
            HostResponse::AtomicWritten { bytes: 3 },
            HostResponse::AtomicStaged { bytes: 3 },
            HostResponse::AtomicTempsSwept { removed_paths: vec![PathBuf::from("/w/a.tmp.1")] },
            HostResponse::LockAcquired { lease_id: "lease-1".into() },
            HostResponse::LockBusy,
            HostResponse::LockHeartbeat { lease_id: "lease-1".into() },
            HostResponse::LockReleased { lease_id: "lease-1".into() },
            HostResponse::CliQualification {
                qualification: serde_json::json!({ "discovery": { "cliId": "claude" } }),
            },
            HostResponse::Catalog {
                entries: vec![WireFileEntry {
                    path: "a/link".into(),
                    size: 0,
                    modified_ms: Some(2),
                    sha256: None,
                    is_dir: false,
                    is_link: true,
                }],
                truncated: false,
                total_bytes: 0,
                errors: vec!["a: directory cannot be listed".into()],
            },
            HostResponse::CatalogDelta { added: vec![], changed: vec![], removed: vec![] },
            HostResponse::FileMatches { files: vec![], total_matches: 0, truncated: false },
            HostResponse::ConversationSearch {
                results: vec![WireConversationSearchHit {
                    conversation_id: "conversation-1".into(),
                    message_id: "message-1".into(),
                    role: "user".into(),
                    created_at: "2026-01-01T00:00:00.000Z".into(),
                    snippet: "needle".into(),
                    snippet_match_start: 0,
                    snippet_match_length: 6,
                }],
                next_offset: None,
                total_matches: 1,
            },
            HostResponse::Symbols { symbols: vec![], truncated: false },
            HostResponse::Events {
                envelopes: serde_json::json!([]),
                next_sequence: 5,
                truncated_tail: false,
            },
            HostResponse::StoreStats { stats: serde_json::json!({}) },
            HostResponse::Appended { sequences: vec![1, 2], head_digest: "2".repeat(64) },
            HostResponse::Checkpointed { sequence: 9 },
        ];
        for response in responses {
            let envelope = ResponseEnvelope::ok(RequestId(1), response.clone());
            let json = serde_json::to_string(&envelope).expect("serialize");
            let back: ResponseEnvelope = serde_json::from_str(&json).expect("deserialize");
            assert_eq!(back, envelope, "round trip failed for {response:?}");
        }
    }
}

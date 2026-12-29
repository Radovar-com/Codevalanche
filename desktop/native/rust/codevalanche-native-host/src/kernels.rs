//! The dispatcher: wire requests in, kernel calls out, wire responses back.
//!
//! This is the one place where the wire vocabulary in `codevalanche-host-api` meets
//! the kernels' own types. Keeping the conversion here — rather than
//! serializing kernel types directly — is what lets a kernel rename a field for
//! clarity without breaking every client that ever spoke to it.
//!
//! ## Refusals are forwarded, never rewritten
//!
//! When a kernel says `no_match`, the client sees `no_match`. The dispatcher
//! attaches which kernel spoke and whether the caller could plausibly fix it,
//! and changes nothing else. A host that remaps error codes into a second
//! vocabulary produces clients that handle one spelling and silently miss the
//! other.

use codevalanche_contained_fs::path_guard::verify_contained;
use codevalanche_contained_fs::{ContainedFs, FsGrant, GrantMode, Refusal as ContainmentRefusal};
use codevalanche_fs_journal::lock::{try_acquire_directory, DirectoryLockGuard};
use codevalanche_fs_journal::meta::{hash_file, FileKind, FileMeta};
use codevalanche_fs_journal::paths::{join_within, SafeRelPath};
use codevalanche_fs_journal::sweep::sweep_atomic_temp_files;
use codevalanche_fs_journal::FsLimits;
use codevalanche_host_api::request::{
    PriorSplice, WireConversationSearchMessage, WireNeedle, WireTextEdit,
};
use codevalanche_host_api::response::{
    WireConversationSearchHit, WireFileEntry, WireFileMatches, WireMatch, WireSymbol,
    WireUnscannedPath,
};
use codevalanche_host_api::{HostRequest, HostResponse, RequestId, ResponseEnvelope, WireError};
use codevalanche_host_runtime::Dispatch;
use codevalanche_index_core::candidates::find_candidate_paths;
use codevalanche_index_core::catalog::{Catalog, FileEntry};
use codevalanche_index_core::conversation::{
    search_conversation_messages, ConversationSearchMessage,
};
use codevalanche_index_core::grep::{grep_catalog, GrepNeedle, GrepRequest};
use codevalanche_index_core::ignore::IgnoreRules;
use codevalanche_index_core::symbols::{extract_symbols, SymbolKind};
use codevalanche_index_core::walk::{refresh, walk, WalkOptions, WalkReport};
use codevalanche_index_core::{IndexError, IndexLimits};
use codevalanche_text_core::diff::{
    apply_unified_diff, format_unified_diff, group_hunks, parse_unified_diff, ApplyOptions, DiffOp,
    DiffOptions, FileHeader, UnifiedDiff,
};
use codevalanche_text_core::encoding::{ByteOrderMark, Newline};
use codevalanche_text_core::lines::{split_lines, LineIndex};
use codevalanche_text_core::patch_target::{resolve_exact_patch_target, resolve_patch_target};
use codevalanche_text_core::replace::{self, Needle, Occurrence, ReplaceEdit, ReplaceRequest};
use codevalanche_text_core::search::{compile_regex, literal, RegexOptions, SearchOptions};
use codevalanche_text_core::{TextError, TextErrorCode, TextLimits};
use codevalanche_workspace_kernel::apply::{apply_plan, recover_workspace, ApplyInput};
use codevalanche_workspace_kernel::patch::{plan_batch, read_workspace_file, PlanInput};
use codevalanche_workspace_kernel::policy::{Access, PolicyDocument};
use codevalanche_workspace_kernel::receipt::ReceiptChain;
use codevalanche_workspace_kernel::{MutationBatch, PathPolicy, WorkspaceError};

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// Internal dispatch options; the HostRequest wire representation is unchanged.
struct IndexGrepExecutionOptions {
    max_matches: Option<usize>,
    max_matches_per_file: Option<usize>,
    whole_word: bool,
    use_workspace_ignore_files: bool,
}

/// The kernels this host fronts.
#[derive(Debug, Clone)]
pub struct Kernels {
    borrowed: Arc<Mutex<BorrowState>>,
    limits: TextLimits,
    index_limits: IndexLimits,
    /// The receipt chain for mutations applied in this session.
    ///
    /// Per session rather than persisted: a chain that restarted from genesis
    /// on every process would prove nothing across a restart, and one that
    /// persisted would need its own durability story. The honest scope today is
    /// "this session", and the chain says so by starting at genesis.
    receipts: Arc<Mutex<ReceiptChain>>,
    /// Host-owned compatibility leases. Every worker clone sees the same map;
    /// dropping the final host clone drops every guard and releases cleanly.
    file_locks: Arc<Mutex<HashMap<String, DirectoryLockGuard>>>,
    next_file_lock_id: Arc<AtomicU64>,
}

impl Kernels {
    pub fn new() -> Self {
        Self {
            limits: TextLimits::DEFAULT,
            index_limits: IndexLimits::DEFAULT,
            borrowed: Arc::new(Mutex::new(BorrowState::default())),
            receipts: Arc::new(Mutex::new(ReceiptChain::new())),
            file_locks: Arc::new(Mutex::new(HashMap::new())),
            next_file_lock_id: Arc::new(AtomicU64::new(1)),
        }
    }
}

impl Default for Kernels {
    fn default() -> Self {
        Self::new()
    }
}

impl Dispatch for Kernels {
    fn dispatch(&mut self, id: RequestId, request: HostRequest) -> ResponseEnvelope {
        let label = request.label();
        match self.handle(request) {
            Ok(response) => ResponseEnvelope::ok(id, response),
            Err(error) => ResponseEnvelope::err(id, error.with_label(label)),
        }
    }
}

/// A refusal on its way out, before the request label is attached.
#[derive(Debug, Clone)]
struct PendingError(WireError);

const MAX_ACCEPTED_BORROWS: usize = 64;
const MAX_BORROW_RECEIPTS: usize = 1024;
const BORROW_HISTORY_WORDS: usize = 131_072;
const BORROW_HISTORY_SATURATION_PERMILLE: usize = 600;

#[derive(Debug, Default)]
struct BorrowState {
    accepted: HashMap<String, AcceptedBorrow>,
    executing: HashMap<String, ExecutingBorrow>,
    receipts: HashMap<String, BorrowReceipt>,
    receipt_order: VecDeque<String>,
    retired_seen: Vec<u64>,
    retired_seen_bits: usize,
}

impl BorrowState {
    fn remember_borrowed_operation(&mut self, operation_id: &str) {
        if self.retired_seen.is_empty() {
            self.retired_seen.resize(BORROW_HISTORY_WORDS, 0);
        }
        for bit in borrowed_history_positions(operation_id) {
            let word = &mut self.retired_seen[bit / u64::BITS as usize];
            let mask = 1_u64 << (bit % u64::BITS as usize);
            if *word & mask == 0 {
                *word |= mask;
                self.retired_seen_bits += 1;
            }
        }
    }

    fn was_borrowed_operation(&self, operation_id: &str) -> bool {
        !self.retired_seen.is_empty()
            && borrowed_history_positions(operation_id)
                .into_iter()
                .all(|bit| {
                    self.retired_seen[bit / u64::BITS as usize]
                        & (1_u64 << (bit % u64::BITS as usize))
                        != 0
                })
    }

    fn borrowed_history_saturated(&self) -> bool {
        self.retired_seen_bits.saturating_mul(1000) / (BORROW_HISTORY_WORDS * u64::BITS as usize)
            >= BORROW_HISTORY_SATURATION_PERMILLE
    }

    fn was_borrowed_operation_in_any_resource(&self, operation_id: &str) -> bool {
        self.was_borrowed_operation(operation_id)
            || ["workspace-agent-tool-history", "local-prefix-cache"]
                .into_iter()
                .any(|resource| {
                    self.was_borrowed_operation(&borrowed_state_key(resource, operation_id))
                })
    }
}

fn borrowed_state_key(resource: &str, operation_id: &str) -> String {
    format!("{resource}\0{operation_id}")
}

fn borrowed_key_operation_id(key: &str) -> &str {
    key.rsplit_once('\0')
        .map_or(key, |(_, operation_id)| operation_id)
}

fn borrowed_history_positions(operation_id: &str) -> [usize; 4] {
    let mut hasher = codevalanche_sha256::Sha256::new();
    hasher.update(b"borrowed-operation/v1\0");
    hasher.update(operation_id.as_bytes());
    let digest = hasher.finalize();
    std::array::from_fn(|index| {
        let offset = index * 8;
        let word = u64::from_le_bytes(digest[offset..offset + 8].try_into().unwrap());
        (word as usize) % (BORROW_HISTORY_WORDS * u64::BITS as usize)
    })
}

#[derive(Debug)]
struct AcceptedBorrow {
    handles: Vec<File>,
    request: HostRequest,
    offer_sha256: String,
    request_sha256: String,
    accepted_response: HostResponse,
}

#[derive(Debug, Clone)]
struct ExecutingBorrow {
    offer_sha256: String,
    request_sha256: String,
    accepted_response: HostResponse,
}

#[derive(Debug, Clone)]
struct BorrowReceipt {
    offer_sha256: String,
    request_sha256: String,
    accepted_response: HostResponse,
    result: Result<HostResponse, PendingError>,
}

impl PendingError {
    fn with_label(self, label: &str) -> WireError {
        let mut error = self.0;
        if error.detail.is_empty() {
            error.detail = format!("{label} was refused");
        }
        error
    }
}

impl From<TextError> for PendingError {
    fn from(error: TextError) -> Self {
        Self(WireError::new(
            "text",
            error.code.as_str(),
            error.detail.clone(),
            caller_can_fix(error.code),
        ))
    }
}

/// Whether the caller could plausibly succeed by changing the request.
///
/// The agent loop branches on this to decide between spending another turn on a
/// better anchor and surfacing the failure to the user, so the classification
/// is explicit rather than inferred from the message.
const fn caller_can_fix(code: TextErrorCode) -> bool {
    matches!(
        code,
        TextErrorCode::NoMatch
            | TextErrorCode::AmbiguousMatch
            | TextErrorCode::NeedleTooShort
            | TextErrorCode::MalformedPattern
            | TextErrorCode::MalformedDiff
            | TextErrorCode::ContextMismatch
            | TextErrorCode::OverlappingEdits
            | TextErrorCode::StaleBaseline
    )
}

fn host_error(code: &str, detail: impl Into<String>, caller_fixable: bool) -> PendingError {
    PendingError(WireError::new("host", code, detail, caller_fixable))
}

fn validate_borrow_identity(operation_id: &str, request_sha256: &str) -> Result<(), PendingError> {
    if operation_id.is_empty()
        || operation_id.len() > 160
        || operation_id.chars().any(char::is_control)
        || request_sha256.len() != 64
        || !request_sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(host_error(
            "borrow_invalid",
            "borrow operation id or request digest is invalid",
            true,
        ));
    }
    Ok(())
}

fn borrowed_receipt_sha256(
    operation_id: &str,
    request_sha256: &str,
    response: &HostResponse,
) -> String {
    codevalanche_sha256::sha256_hex(
        &serde_json::to_vec(&(operation_id, request_sha256, response))
            .expect("closed native response serializes"),
    )
}

fn pause_share_lease_test_boundary(
    parent: &std::path::Path,
    phase: &str,
) -> Result<(), PendingError> {
    if std::env::var("NODE_ENV").as_deref() != Ok("test")
        || std::env::var("CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_PHASE").as_deref() != Ok(phase)
    {
        return Ok(());
    }
    let root = std::env::var_os("CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_ROOT")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| host_error("borrow_test_pause_invalid", "pause root is invalid", false))?;
    let physical_root = std::fs::canonicalize(&root)
        .map_err(|error| host_error("borrow_test_pause_invalid", error.to_string(), false))?;
    let physical_parent = std::fs::canonicalize(parent)
        .map_err(|error| host_error("borrow_test_pause_invalid", error.to_string(), false))?;
    if physical_root != physical_parent {
        return Err(host_error(
            "borrow_test_pause_invalid",
            "pause root does not match the atomic target parent",
            false,
        ));
    }
    let pending = root.join(format!("native-{phase}.json"));
    let continue_path = root.join(format!("native-continue-{phase}"));
    codevalanche_fs_journal::atomic::write_scratch_file(
        &pending,
        format!("{{\"pid\":{},\"phase\":{phase:?}}}\n", std::process::id()).as_bytes(),
    )
    .map_err(|error| host_error("borrow_test_pause_failed", error.to_string(), false))?;
    let started = std::time::Instant::now();
    while !continue_path.exists() {
        if started.elapsed() > std::time::Duration::from_secs(30) {
            return Err(host_error(
                "borrow_test_pause_timeout",
                format!("test did not continue {phase}"),
                false,
            ));
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    Ok(())
}

fn validate_file_lock_path_and_time(
    path: &std::path::Path,
    stale_ms: u64,
    now_ms: i64,
) -> Result<(), PendingError> {
    if !path.is_absolute() {
        return Err(host_error(
            "malformed_payload",
            "fsLockTryAcquire.path must be absolute",
            true,
        ));
    }
    if !(2_000..=24 * 60 * 60 * 1_000).contains(&stale_ms) {
        return Err(host_error(
            "malformed_payload",
            "fsLockTryAcquire.staleMs must be between 2000 and 86400000",
            true,
        ));
    }
    if now_ms < 0 {
        return Err(host_error(
            "malformed_payload",
            "fsLockTryAcquire.nowMs must be non-negative",
            true,
        ));
    }
    Ok(())
}

fn validate_lease_id(lease_id: &str) -> Result<(), PendingError> {
    if lease_id.is_empty() || lease_id.len() > 160 || !lease_id.is_ascii() {
        return Err(host_error(
            "malformed_payload",
            "file-lock lease id must be 1..160 ASCII bytes",
            true,
        ));
    }
    Ok(())
}

fn diff_options(options: codevalanche_host_api::request::WireDiffPresentation) -> DiffOptions {
    DiffOptions {
        context_lines: options.context_lines,
        ignore_trailing_whitespace: options.ignore_trailing_whitespace,
        ignore_whitespace_runs: options.ignore_whitespace_runs,
        ignore_ascii_case: options.ignore_ascii_case,
        patience: options.patience,
    }
}

impl From<codevalanche_fs_journal::FsError> for PendingError {
    fn from(error: codevalanche_fs_journal::FsError) -> Self { Self::from_fs(&error) }
}

impl PendingError {
    /// Wraps a durable-write refusal, preserving its code and its path.
    fn from_fs(error: &codevalanche_fs_journal::FsError) -> Self {
        let mut wire = WireError::new(
            "fs",
            error.code.as_str(),
            error.detail.clone(),
            matches!(
                error.code,
                codevalanche_fs_journal::FsErrorCode::InvalidPath
                    | codevalanche_fs_journal::FsErrorCode::PathEscape
                    | codevalanche_fs_journal::FsErrorCode::NotFound
                    | codevalanche_fs_journal::FsErrorCode::AlreadyExists
            ),
        );
        wire.path.clone_from(&error.path);
        Self(wire)
    }
}

/// Proves against the FILESYSTEM that a lexically safe relative path cannot
/// leave the session root, and returns the path that was proven.
///
/// ## The hole this closes
///
/// [`SafeRelPath::parse`] and [`join_within`] answer a question about SPELLING:
/// `..`, a leading separator, a drive letter, a UNC or device prefix, a control
/// character, a trailing dot or space, a reserved Windows device name. Neither
/// performs any IO — `paths.rs` says so itself — so neither can know what the
/// filesystem does with a component at resolve time. `notes/evil/doc.txt` is
/// perfectly well spelled; if `evil` is a junction pointing at `C:\` it names a
/// file nobody granted. The FINAL component was already covered, because
/// [`FileMeta::read`] stats with `symlink_metadata` and a link is therefore
/// never a regular file. Every component before it was not.
///
/// ## Whose decision this is
///
/// `codevalanche-contained-fs::path_guard` — the crate that already owns
/// canonicalization, the reparse walk (symlinks AND Windows junctions) and the
/// hard-link count for this repository. It is called, not copied. A second
/// reparse walk here would be a third implementation of one decision, and the
/// weakest of several implementations is the one an attacker gets to choose.
///
/// ## Per FILE, never per REQUEST
///
/// Only the components of THIS path are walked. A junction anywhere else under
/// the root — `node_modules`, which this repository junctions everywhere — is
/// never stat-ed and can never refuse a patch to an unrelated file. That
/// distinction is the recurring bug class in this kernel and it is asserted, not
/// asserted-in-a-comment: see
/// `a_junction_elsewhere_under_the_root_refuses_nothing_else`.
fn contained_target(
    root: &std::path::Path,
    rel: &SafeRelPath,
) -> Result<std::path::PathBuf, PendingError> {
    // Resolved ONCE, here. The proof compares the resolved target against the
    // resolved root, so a session root that is itself reached through a junction
    // — a worktree, a redirected `%TEMP%`, a mapped drive — has to be resolved
    // first, or every path under it would "escape" and the check would be an
    // outage wearing a containment costume.
    let resolved_root = std::fs::canonicalize(root).map_err(|error| {
        PendingError::from_fs(&codevalanche_fs_journal::FsError::from_io(
            &error,
            Some(root),
            "the session root could not be resolved on disk, so nothing can be proven inside it",
        ))
    })?;
    let components: Vec<String> = rel.components().map(str::to_owned).collect();
    verify_contained(&resolved_root, &components)
        .map_err(|refusal| containment_refusal(rel.as_str(), &refusal))
}

/// Maps a containment refusal onto the `fs` codes this seam already forwards.
///
/// No second vocabulary is invented. `unexpected_link` is the fs kernel's own
/// word for "a symlink, junction, or reparse point was encountered where the
/// operation refuses to follow one" and `path_escape` is its word for leaving
/// the root; both already reach clients from this seam through
/// [`PendingError::from_fs`]. The authority's own machine code travels verbatim
/// in the detail, so which check fired is never lost — only which wire word
/// carries it.
fn containment_refusal(path: &str, refusal: &ContainmentRefusal) -> PendingError {
    PendingError::from_fs(&codevalanche_desktop_route_domains::containment::fs_error(path, refusal))
}

impl From<WorkspaceError> for PendingError {
    fn from(error: WorkspaceError) -> Self {
        let mut wire = WireError::new(
            "workspace",
            error.code.as_str(),
            error.detail.clone(),
            error.code.is_caller_fixable(),
        );
        wire.path.clone_from(&error.path);
        Self(wire)
    }
}

/// Compiles a policy document, or the permissive one when the caller sent none.
///
/// `allow_all` is only reachable when the caller explicitly omitted a policy,
/// which means their authority is enforced upstream. It is never a fallback for
/// a policy that failed to parse: a malformed policy is refused, because
/// interpreting a broken deny rule as "no rule" fails open.
fn compile_policy(policy: Option<serde_json::Value>) -> Result<PathPolicy, PendingError> {
    let Some(value) = policy else {
        return Ok(PathPolicy::allow_all());
    };
    let document: PolicyDocument = serde_json::from_value(value)
        .map_err(|error| host_error("malformed_payload", format!("policy: {error}"), true))?;
    Ok(PathPolicy::compile(&document)?)
}

/// The wire spelling of a newline convention.
fn newline_name(newline: &Newline) -> &'static str {
    match newline {
        Newline::Lf => "lf",
        Newline::Crlf => "crlf",
        Newline::Cr => "cr",
        Newline::None => "none",
        Newline::Mixed(_) => "mixed",
    }
}

/// The wire spelling of a byte-order mark.
const fn bom_name(bom: ByteOrderMark) -> &'static str {
    match bom {
        ByteOrderMark::None => "none",
        ByteOrderMark::Utf8 => "utf8",
        ByteOrderMark::Utf16Le => "utf16_le",
        ByteOrderMark::Utf16Be => "utf16_be",
    }
}

impl From<IndexError> for PendingError {
    fn from(error: IndexError) -> Self {
        Self(WireError::new(
            "index",
            error.code.as_str(),
            error.detail.clone(),
            error.code.is_caller_fixable(),
        ))
    }
}

/// Renders one catalog entry for the wire.
fn wire_entry(entry: &FileEntry) -> WireFileEntry {
    WireFileEntry {
        path: entry.path.clone(),
        size: entry.identity.size,
        modified_ms: entry.identity.modified_ms,
        sha256: entry.identity.sha256.clone(),
        is_dir: entry.is_dir,
        is_link: entry.is_link,
    }
}

/// One conversion, used by both search paths.
///
/// Duplicating it would let `index.grep` and `index.candidates` disagree about
/// what a needle means, which is the one thing a pre-pass and the report built
/// on it must never do.
fn wire_needle_to_grep(needle: &WireNeedle) -> GrepNeedle {
    match needle {
        WireNeedle::Literal {
            text,
            case_insensitive,
        } => GrepNeedle::Literal {
            text: text.clone(),
            case_insensitive: *case_insensitive,
        },
        WireNeedle::Regex {
            pattern,
            case_insensitive,
            multi_line,
        } => GrepNeedle::Regex {
            pattern: pattern.clone(),
            case_insensitive: *case_insensitive,
            multi_line: *multi_line,
        },
    }
}

/// Renders a whole walk for the wire — the catalog AND what the walk could not
/// do.
///
/// Takes the report rather than the catalog so the two cannot be separated at
/// the call site. They were: `index.walk` returned `report.catalog` and dropped
/// `report.errors` on the floor, which turned an unopenable directory into a
/// shorter catalog with nothing on it to say so. `index.candidates` already
/// folded the same errors in, so the host was answering the same question two
/// different ways depending on which request asked it.
fn catalog_response(report: &WalkReport) -> HostResponse {
    HostResponse::Catalog {
        entries: report.catalog.entries.values().map(wire_entry).collect(),
        truncated: report.catalog.truncated,
        total_bytes: report.catalog.total_bytes,
        errors: report.errors.clone(),
    }
}

/// The wire spelling of a symbol kind.
///
/// A `match` rather than a derive so the strings are chosen here, next to the
/// `WireSymbol` doc that promises them, instead of following whatever serde
/// happens to render for the kernel's own enum.
const fn symbol_kind_name(kind: SymbolKind) -> &'static str {
    match kind {
        SymbolKind::Function => "function",
        SymbolKind::Class => "class",
        SymbolKind::Struct => "struct",
        SymbolKind::Enum => "enum",
        SymbolKind::Interface => "interface",
        SymbolKind::TypeAlias => "type",
        SymbolKind::Const => "const",
        SymbolKind::Method => "method",
        SymbolKind::Other => "other",
    }
}

/// Renders one match for the wire, with its 1-based line and a bounded excerpt.
///
/// `utf16` is a forward-only cursor shared across the matches of one subject:
/// converting each byte offset from the start of the document independently
/// would re-walk the text once per match, which is quadratic on exactly the
/// documents that produce many matches.
fn wire_match(
    subject: &str,
    index: &LineIndex,
    span: codevalanche_text_core::ByteSpan,
    utf16: &mut Utf16Wire,
) -> WireMatch {
    let zero_based = index.line_at(span.start).unwrap_or(0);
    let line = zero_based + 1;
    let line_start = index.line_start(zero_based).unwrap_or(0);
    let text = span.slice(subject).unwrap_or("");
    let utf16_line_start = utf16.at(subject, line_start);
    let utf16_start = utf16.at(subject, span.start);
    let utf16_end = utf16.at(subject, span.end);
    WireMatch {
        start: span.start,
        end: span.end,
        line,
        // Scalar values, the text kernel's convention: the prefix a human reads
        // before the match on its own line.
        column: subject
            .get(line_start..span.start)
            .map_or(1, |prefix| prefix.chars().count() + 1),
        utf16_start,
        utf16_end,
        utf16_column: utf16_start.saturating_sub(utf16_line_start) + 1,
        text: codevalanche_host_api::response::truncate_match_text(text),
    }
}

/// Byte offset to UTF-16 code-unit offset, in one forward pass.
///
/// A second copy of the index kernel's cursor rather than a shared one: the two
/// live on opposite sides of the crate boundary, and exporting a helper from a
/// kernel so a host can avoid writing ten lines would couple them for no gain.
#[derive(Debug, Default)]
struct Utf16Wire {
    byte: usize,
    utf16: usize,
}

impl Utf16Wire {
    fn at(&mut self, text: &str, byte: usize) -> usize {
        if byte < self.byte {
            self.byte = 0;
            self.utf16 = 0;
        }
        if byte > self.byte {
            match text.get(self.byte..byte) {
                Some(slice) => {
                    self.utf16 += slice.encode_utf16().count();
                    self.byte = byte;
                }
                None => {
                    self.utf16 = text
                        .get(..byte)
                        .map_or(self.utf16, |slice| slice.encode_utf16().count());
                    self.byte = byte;
                }
            }
        }
        self.utf16
    }
}

/// UTF-16 code-unit offset to BYTE offset, or `None` when there is no such
/// boundary.
///
/// The inverse direction from [`Utf16Wire`], and the direction that can fail.
/// A UTF-16 offset can land in the middle of a surrogate pair — an astral
/// character is two code units and one `char` — and there is no byte offset
/// there. Returning `None` rather than rounding is the whole point: rounding
/// would produce a splice one character off, which reads as ordinary text and
/// has no downstream symptom.
///
/// Linear, and called at most twice per splice. A batch carries a handful of
/// splices, so this is a walk of the document per edit, not per byte.
fn utf16_offset_to_byte(text: &str, utf16_offset: usize) -> Option<usize> {
    let mut units = 0usize;
    for (byte, character) in text.char_indices() {
        if units == utf16_offset {
            return Some(byte);
        }
        if units > utf16_offset {
            return None;
        }
        units += character.len_utf16();
    }
    (units == utf16_offset).then_some(text.len())
}

/// What the caller claims the document it is holding IS.
///
/// The digest and the splices are one statement, not two: the digest vouches
/// for the bytes on disk and the splices say what has been done to them since,
/// and either without the other describes a document nobody has. Carried
/// together so the handler cannot check one and forget the other.
struct ClaimedDocument<'a> {
    /// SHA-256, lowercase hex, of the file as it sits on disk.
    expected_sha256: &'a str,
    /// Edits already applied in memory, in the order applied.
    prior_splices: &'a [PriorSplice],
}

/// Rebuild the caller's in-memory document from the bytes on disk.
///
/// Applied IN ORDER, each against the string the previous ones produced,
/// because that is how the caller applied them: every splice's offsets are into
/// the document as it stood at that moment, not into the original file. Applying
/// them in any other order, or all against the original, silently addresses the
/// wrong regions.
///
/// Every refusal here is `caller_fixable`, because every one of them means the
/// splices and the document disagree — which is a request the caller can state
/// correctly, not a fault of this host.
fn apply_prior_splices(
    subject: String,
    splices: &[PriorSplice],
    path: &str,
) -> Result<String, PendingError> {
    if splices.is_empty() {
        return Ok(subject);
    }
    let mut subject = subject;
    for (index, splice) in splices.iter().enumerate() {
        if splice.utf16_start > splice.utf16_end {
            return Err(host_error(
                "patch_target_prior_splice_inverted",
                format!(
                    "prior splice {index} for `{path}` runs from {} to {}, which is backwards",
                    splice.utf16_start, splice.utf16_end
                ),
                true,
            ));
        }
        let start = utf16_offset_to_byte(&subject, splice.utf16_start);
        let end = utf16_offset_to_byte(&subject, splice.utf16_end);
        let (Some(start), Some(end)) = (start, end) else {
            return Err(host_error(
                "patch_target_prior_splice_out_of_range",
                format!(
                    "prior splice {index} for `{path}` addresses UTF-16 [{}, {}) of a document \
                     that is {} code units long, or lands inside a surrogate pair. Refusing \
                     rather than rounding: a splice one character off produces text nothing \
                     downstream can tell from the text that was reviewed.",
                    splice.utf16_start,
                    splice.utf16_end,
                    subject.encode_utf16().count(),
                ),
                true,
            ));
        };
        subject.replace_range(start..end, &splice.replacement);
    }
    Ok(subject)
}

impl Kernels {
    /// Routes one authorized request to its kernel.
    ///
    /// The match is EXHAUSTIVE, with no catch-all arm. Every family is wired, so
    /// a new request variant must now be handled here or the crate does not
    /// compile. That is strictly better than the runtime `not_implemented`
    /// refusal this used to fall through to: a compile error is found by the
    /// person adding the variant, and a runtime refusal is found by a user.
    fn handle(&mut self, request: HostRequest) -> Result<HostResponse, PendingError> {
        match request {
            HostRequest::TextDiff { old, new, options } => self.text_diff(&old, &new, options),
            HostRequest::TextFormatPatch {
                old_path,
                new_path,
                old,
                new,
                options,
            } => self.text_format_patch(&old_path, &new_path, &old, &new, options),
            HostRequest::TextApplyPatch {
                target,
                diff,
                max_fuzz_lines,
                max_offset_lines,
            } => self.text_apply_patch(&target, &diff, max_fuzz_lines, max_offset_lines),
            HostRequest::TextSearch {
                subject,
                needle,
                max_matches,
                whole_word,
            } => self.text_search(&subject, &needle, max_matches, whole_word),
            HostRequest::TextSearchBatch { subjects, needle, max_matches, whole_word } => {
                self.text_search_batch(&subjects, &needle, max_matches, whole_word)
            }
            HostRequest::TextApplyEdits { subject, edits } => {
                self.text_apply_edits(&subject, &edits)
            }
            HostRequest::TextResolvePatchTarget {
                subject,
                old_string,
                new_string,
                exact_only,
            } => Self::text_resolve_patch_target(&subject, &old_string, &new_string, exact_only, 0),
            HostRequest::TextResolvePatchTargetInFile {
                root,
                path,
                expected_sha256,
                prior_splices,
                old_string,
                new_string,
                exact_only,
            } => self.text_resolve_patch_target_in_file(
                &root,
                &path,
                &ClaimedDocument {
                    expected_sha256: &expected_sha256,
                    prior_splices: &prior_splices,
                },
                &old_string,
                &new_string,
                exact_only,
            ),
            HostRequest::TextReplace {
                subject,
                needle,
                replacement,
                occurrence,
                preview_only,
            } => self.text_replace(&subject, &needle, &replacement, &occurrence, preview_only),
            HostRequest::WorkspaceRead { root, path } => self.workspace_read(&root, &path),
            HostRequest::AiUsageRead { input } => Ok(HostResponse::AiUsage { response: crate::usage_transport::handle(&input, crate::ai_usage::handle) }),
            HostRequest::UsageProfileRead { input } => Ok(HostResponse::UsageProfile { response: crate::usage_transport::handle(&input, crate::usage_profile::handle) }),
            HostRequest::ModelsCatalog { input } => Ok(HostResponse::ModelsCatalog { response: crate::models_catalog::handle(&input) }),
            HostRequest::DesktopReleaseHistoryRead { input } => Ok(HostResponse::DesktopReleaseHistory { response: crate::desktop_release_history::handle(&input) }),
            HostRequest::DesktopHealthRead { now, agent_journal } => Ok(HostResponse::DesktopHealth { response: crate::desktop_health::handle(&now, &agent_journal) }),
            HostRequest::DesktopVisualFrameRead {} => Ok(HostResponse::DesktopVisualFrame { response: crate::desktop_visual_frame::handle() }),
            HostRequest::DesktopFeatureFlagsRead { flags_path, environment_override, remotely_disabled } => {
                Ok(HostResponse::DesktopFeatureFlags {
                    response: crate::feature_flags::handle(flags_path.as_deref(), environment_override.as_deref(), remotely_disabled, "GET", ""),
                })
            }
            HostRequest::DesktopFeatureFlagsWrite { flags_path, environment_override, remotely_disabled, body } => {
                Ok(HostResponse::DesktopFeatureFlags {
                    response: crate::feature_flags::handle(flags_path.as_deref(), environment_override.as_deref(), remotely_disabled, "PUT", &body),
                })
            }
            HostRequest::DesktopArchiveConversations { input } => {
                Ok(HostResponse::DesktopArchiveConversations {
                    response: crate::archive_conversations::handle(&input),
                })
            }
            HostRequest::DesktopThirdPartyNoticesRead { cwd, packaged_resources_path } => {
                Ok(HostResponse::DesktopThirdPartyNotices {
                    response: crate::desktop_third_party_notices::read(&cwd, packaged_resources_path.as_deref()),
                })
            }
            HostRequest::DesktopTerminalShellsRead { platform, cwd, environment } => {
                Ok(HostResponse::DesktopTerminalShells { response: crate::terminal_shells::read(&platform, &cwd, &environment) })
            }
            HostRequest::DesktopBootTimeline { request } => {
                Ok(HostResponse::DesktopBootTimeline { response: crate::desktop_boot_timeline::handle(&request) })
            }
            HostRequest::DesktopDiskCleanup { request } => {
                Ok(HostResponse::DesktopDiskCleanup { response: crate::desktop_disk_cleanup::execute(&request) })
            }
            HostRequest::DesktopDiagnosticPack { request } => {
                Ok(HostResponse::DesktopDiagnosticPack { response: crate::desktop_diagnostic_pack::execute(&request) })
            }
            HostRequest::StudioAppUiStateRead { tenant_root, tenant_id_units, user_id_units, now, raw_response } => {
                Ok(HostResponse::StudioAppUiState {
                    response: crate::http_response_frame::opt_in(crate::studio_app_ui_state::handle(&tenant_root, &tenant_id_units, &user_id_units, "GET", "", &now, crate::studio_app_ui_state::WritePathState::default()), raw_response),
                })
            }
            HostRequest::StudioAppUiStateWrite { tenant_root, tenant_id_units, user_id_units, now, body, raw_response, path_resolution_error, write_path_encoding_invalid } => {
                Ok(HostResponse::StudioAppUiState {
                    response: crate::http_response_frame::opt_in(crate::studio_app_ui_state::handle(&tenant_root, &tenant_id_units, &user_id_units, "PATCH", &body, &now, crate::studio_app_ui_state::WritePathState { resolution_error: path_resolution_error.as_deref(), encoding_invalid: write_path_encoding_invalid }), raw_response),
                })
            }
            HostRequest::WorkspaceStat { root, path } => self.workspace_stat(&root, &path),
            HostRequest::WorkspacePlan {
                root,
                batch,
                policy,
            } => self.workspace_plan(&root, batch, policy),
            HostRequest::WorkspaceEvaluatePolicy {
                policy,
                paths,
                access,
            } => Self::workspace_evaluate_policy(policy, &paths, &access),
            HostRequest::WorkspaceApply {
                root,
                batch,
                now_ms,
            } => self.workspace_apply(&root, batch, now_ms),
            HostRequest::WorkspaceRecover {
                root,
                state_dir,
                now_ms,
            } => self.workspace_recover(&root, &state_dir, now_ms),
            HostRequest::WorkspaceTurn { root, state_base, action, turn_id, previous_id, owner_pid, custody_refs, dead_owner_pids, now_ms, .. } => {
                self.workspace_turn(&root, &state_base, &action, turn_id.as_deref(), previous_id.as_deref(), owner_pid, custody_refs, &dead_owner_pids, now_ms)
            }
            HostRequest::FsBorrowOffer { offer } => self.fs_borrow_offer(offer),
            HostRequest::FsBorrowCommit {
                operation_id,
                request_sha256,
            } => self.fs_borrow_commit(&operation_id, &request_sha256),
            HostRequest::FsWriteAtomic {
                path,
                content,
                encoding,
                retain_staging,
            } => Self::fs_write_atomic(&path, &content, &encoding, retain_staging),
            HostRequest::FsLocalPrefixCacheCommit(request) => {
                Self::fs_local_prefix_cache_commit_dormant(&request)
            }
            HostRequest::FsSweepAtomicTemps {
                root,
                stale_before_ms,
            } => Self::fs_sweep_atomic_temps(&root, stale_before_ms),
            HostRequest::FsLockTryAcquire {
                path,
                stale_ms,
                now_ms,
            } => self.fs_lock_try_acquire(&path, stale_ms, now_ms),
            HostRequest::FsLockHeartbeat { lease_id, now_ms } => {
                self.fs_lock_heartbeat(&lease_id, now_ms)
            }
            HostRequest::FsLockRelease { lease_id } => self.fs_lock_release(&lease_id),
            HostRequest::CliQualify { input } => {
                let qualification = codevalanche_cli_discovery::qualify_json(input)
                    .map_err(|error| host_error("cli_qualification_invalid", error, true))?;
                Ok(HostResponse::CliQualification { qualification })
            }
            HostRequest::IndexWalk {
                root,
                ignore,
                max_entries,
                hash_content,
            } => self.index_walk(&root, &ignore, max_entries, hash_content),
            HostRequest::IndexRefresh { root, catalog } => self.index_refresh(&root, catalog),
            HostRequest::IndexGrep {
                root,
                needle,
                include,
                exclude,
                max_matches,
                max_matches_per_file,
                whole_word,
                use_workspace_ignore_files,
            } => self.index_grep(
                &root,
                &needle,
                &include,
                &exclude,
                IndexGrepExecutionOptions {
                    max_matches,
                    max_matches_per_file,
                    whole_word,
                    use_workspace_ignore_files,
                },
            ),
            HostRequest::IndexCandidates {
                root,
                needle,
                include,
                exclude,
                whole_word,
                use_workspace_ignore_files,
            } => self.index_candidates(
                &root,
                &needle,
                &include,
                &exclude,
                whole_word,
                use_workspace_ignore_files,
            ),
            HostRequest::IndexConversationSearch {
                messages,
                query,
                offset,
                limit,
            } => Self::index_conversation_search(&messages, &query, offset, limit),
            HostRequest::IndexSymbols { root, path } => self.index_symbols(&root, path.as_deref()),
            // The durable family is gone from the protocol entirely (North Star
            // plan, Phase 2.1). An audit found the incumbent TypeScript event
            // log is HMAC-keyed with an out-of-tree signed anchor; adopting the
            // Rust store would have traded that for an unkeyed digest chain, so
            // the crate and its request vocabulary were deleted rather than
            // left refusing forever.
        }
    }

    /// Resolves a patch anchor, forwarding the kernel's three-valued answer.
    ///
    /// No `&mut self`: this touches no limits, no receipt chain, and no state at
    /// all. It is here rather than in the text-replace handler because the
    /// ladder it runs is the patch engine's, which is not the replace kernel's —
    /// see [`codevalanche_text_core::patch_target`] for why fusing them would change
    /// which edits the product accepts.
    ///
    /// `applied_prior_splices` is what the caller stated it had already done and
    /// this host actually did. It travels back beside the digest of `subject`
    /// so a client can tell an answer about the document it holds from an answer
    /// about some other document — see [`HostResponse::PatchTarget`].
    fn text_resolve_patch_target(
        subject: &str,
        old_string: &str,
        new_string: &str,
        exact_only: bool,
        applied_prior_splices: usize,
    ) -> Result<HostResponse, PendingError> {
        let resolution = if exact_only {
            resolve_exact_patch_target(subject, old_string, new_string)
        } else {
            resolve_patch_target(subject, old_string, new_string)
        };
        let resolution = serde_json::to_value(&resolution).map_err(|error| {
            host_error(
                "serialization_failed",
                format!("patch target: {error}"),
                false,
            )
        })?;
        Ok(HostResponse::PatchTarget {
            resolution,
            applied_prior_splices,
            subject_sha256: codevalanche_sha256::sha256_hex(subject.as_bytes()),
        })
    }

    /// The same resolution against a file this host opens itself.
    ///
    /// ## Why it exists
    ///
    /// [`Self::text_resolve_patch_target`] takes the document *in the request*,
    /// and the protocol frame is capped at 1 MiB. A document over that cap was
    /// not slow on this kernel, it was unresolvable: the client refused before
    /// writing. Naming the file makes the request a few hundred bytes whatever
    /// the document weighs, and puts the read where the ladder already runs.
    ///
    /// ## Containment
    ///
    /// [`SafeRelPath::parse`] then [`join_within`] — the same pair
    /// [`Self::workspace_stat`] uses, deliberately reused rather than
    /// re-derived. `..`, a leading separator, a drive letter, a UNC or device
    /// prefix, a control character, a trailing dot or space and a reserved
    /// Windows device name are all refused there. Two path validators in one
    /// process drift apart, and the weaker of the two is the one an attacker
    /// gets to choose.
    ///
    /// That pair is lexical and says so: `join_within` performs no IO, so on
    /// its own a symlink or a Windows junction planted *inside* the root still
    /// resolves wherever it points. [`contained_target`] closes that, by asking
    /// `codevalanche-contained-fs` — the containment authority for this repository —
    /// to walk every component of the resolved path and refuse a reparse point
    /// or a hard link ANYWHERE on it, not only at its end. This handler is the
    /// first in this file to ask; [`Self::workspace_stat`] and
    /// [`Self::workspace_read`] still hold the lexical check alone, and the
    /// note on the former records what that costs, measured rather than
    /// suspected.
    ///
    /// ## Why the digest is mandatory
    ///
    /// The caller splices the offsets this returns into a string it is already
    /// holding. Resolve against different bytes and the offsets are still
    /// well-formed, still in range, and still land somewhere: the splice
    /// rewrites the wrong region and nothing anywhere reports a problem. So the
    /// caller states the digest of the document it holds, and any difference —
    /// the file changed under it, the path went somewhere else through a link,
    /// the two sides decoded differently — is a refusal instead of a plausible
    /// corruption.
    ///
    /// ## Why not `read_workspace_file`
    ///
    /// `workspace.read` decodes through `codevalanche_text_core::encoding::decode`,
    /// which normalizes CRLF to LF and strips a BOM, recording both so a
    /// rewrite can restore them. Right for read-modify-write, wrong here: the
    /// caller's copy came from Node's `fs.readFile(path, "utf8")`, which keeps
    /// both. Resolving against normalized text would shift every offset in a
    /// CRLF document by one per preceding line — silently, since the splice
    /// still succeeds — and would make the ladder's line-endings rung
    /// unreachable, because there would never be a `\r` left to recover from.
    /// The bytes are taken verbatim here and only checked for UTF-8.
    ///
    /// ## Why `prior_splices` exists
    ///
    /// The patch engine resolves twice: once against the document as read from
    /// disk, and once against the PARTIALLY EDITED in-memory document, because
    /// an edit that relocates against text an earlier edit in the same batch
    /// just wrote is an edit nobody reviewed. The second document has never been
    /// on disk, so it cannot be named — and shipping it put it straight back
    /// inside the 1 MiB frame this handler exists to escape. The result was a
    /// per-FILE condition surfacing as a per-REQUEST refusal: a patch to any
    /// file over the cap resolved on the first pass and refused on the second.
    ///
    /// So the caller states the edits instead. `expected_sha256` is verified
    /// against the ORIGINAL bytes exactly as before — the splices are applied
    /// after that check, never before it, or the digest would be vouching for a
    /// document the caller assembled rather than the file this host read.
    fn text_resolve_patch_target_in_file(
        &self,
        root: &std::path::Path,
        path: &str,
        claimed: &ClaimedDocument<'_>,
        old_string: &str,
        new_string: &str,
        exact_only: bool,
    ) -> Result<HostResponse, PendingError> {
        // The root is the thing `SafeRelPath` deliberately knows nothing about:
        // its own documentation says escaping is a claim about a root and that
        // `parse` has not been given one. So the one property of the root that
        // this handler must state itself is that it IS a root. A relative or
        // empty root would make `join_within` produce a path resolved against
        // whatever directory the pool happened to spawn this host in, which is
        // a confinement nobody chose.
        if !root.is_absolute() {
            return Err(host_error(
                "patch_target_root_not_absolute",
                format!(
                    "the session root {} is not absolute; a relative root confines nothing",
                    root.display()
                ),
                false,
            ));
        }
        let rel = SafeRelPath::parse(std::path::Path::new(path))
            .map_err(|error| PendingError::from_fs(&error))?;
        // Containment is decided BEFORE anything stats, measures or opens the
        // target. `join_within` is a lexical join and this is the proof that the
        // path it produces is the file the caller was granted -- see
        // [`contained_target`]. Ordering matters: a size or kind refusal about a
        // file the caller may not name is still an answer about that file.
        let absolute = contained_target(root, &rel)?;

        // Size is checked from the metadata BEFORE the read, not from the buffer
        // after it. The whole point of naming a file rather than shipping it is
        // that the caller no longer states its size, so the only bound left is
        // this one — and a bound applied after `read` has already allocated the
        // file is a bound that a ten-gigabyte path walks straight through.
        let meta = FileMeta::read(&absolute).map_err(|error| PendingError::from_fs(&error))?;
        if !meta.kind.is_regular_file() {
            return Err(host_error(
                "patch_target_not_a_file",
                format!(
                    "`{path}` is {} under the session root, not a regular file",
                    meta.kind.as_str()
                ),
                true,
            ));
        }
        self.limits
            .check_document(usize::try_from(meta.size).unwrap_or(usize::MAX))?;

        let bytes = std::fs::read(&absolute).map_err(|error| {
            host_error(
                "patch_target_unreadable",
                format!("`{path}` could not be read under the session root: {error}"),
                true,
            )
        })?;
        // Re-checked against what was actually read: the file may have grown
        // between the stat and the read, and the digest below would catch that
        // anyway, but not before the bytes were in memory.
        self.limits.check_document(bytes.len())?;
        let subject = String::from_utf8(bytes).map_err(|error| {
            host_error(
                "patch_target_not_text",
                format!(
                    "`{path}` is not valid UTF-8 (first bad byte at {}); the caller's copy came \
                     from a UTF-8 read, so there is no shared document to resolve against",
                    error.utf8_error().valid_up_to()
                ),
                false,
            )
        })?;

        let actual = codevalanche_sha256::sha256_hex(subject.as_bytes());
        if actual != claimed.expected_sha256 {
            return Err(host_error(
                "patch_target_digest_mismatch",
                format!(
                    "`{path}` hashes to {actual}; the caller is holding {}. \
                     Refusing rather than answering: offsets resolved against a different \
                     document splice cleanly into the wrong region.",
                    claimed.expected_sha256
                ),
                true,
            ));
        }

        // Only now, with the file vouched for, is it turned into the caller's
        // in-memory document.
        let subject = apply_prior_splices(subject, claimed.prior_splices, path)?;
        // Re-bounded after rebuilding: a splice can grow a document, and the
        // budget checked before the read was a budget on the file.
        self.limits.check_document(subject.len())?;

        Self::text_resolve_patch_target(
            &subject,
            old_string,
            new_string,
            exact_only,
            claimed.prior_splices.len(),
        )
    }

    fn workspace_read(
        &mut self,
        root: &std::path::Path,
        path: &str,
    ) -> Result<HostResponse, PendingError> {
        let decoded = read_workspace_file(root, path, &self.limits)?;
        Ok(HostResponse::FileText {
            sha256: codevalanche_sha256::sha256_hex(decoded.text.as_bytes()),
            // The conventions travel with the content so a caller that writes
            // the file back can restore them. A rewrite that silently converts
            // CRLF to LF produces a diff where every line changed, which is
            // indistinguishable from a real edit.
            newline: newline_name(&decoded.newline).to_owned(),
            bom: bom_name(decoded.bom).to_owned(),
            trailing_newline: decoded.trailing_newline,
            text: decoded.text,
        })
    }

    /// KNOWN GAP, measured on 2026-08-16 and deliberately not closed here.
    ///
    /// This handler and [`Self::workspace_read`] hold the LEXICAL check alone —
    /// `SafeRelPath::parse` then `join_within` — so an intermediate reparse
    /// point is still followed. With a junction planted at `notes/evil` pointing
    /// outside the session root, `notes/evil/secret.txt` was measured to return
    /// `exists: true` with the OUTSIDE file's size and sha256 here, and its full
    /// text through `workspace_read`. `workspace_plan` planned a `writeFile`
    /// against it with an empty refusal list. Only `workspace_apply` refused, at
    /// the durable layer: "`notes/evil` is a symlink, not a directory" — so the
    /// write door is shut and the READ doors and the planner are not.
    ///
    /// It is not closed in this change because closing it belongs to the
    /// workspace vertical, not the text one, and widening a text-vertical fix
    /// across a family nobody reviewed for it is how a containment change turns
    /// into an outage. [`contained_target`] is the call that closes it, applied
    /// the same way it is applied in
    /// [`Self::text_resolve_patch_target_in_file`].
    fn workspace_stat(
        &mut self,
        root: &std::path::Path,
        path: &str,
    ) -> Result<HostResponse, PendingError> {
        let rel = SafeRelPath::parse(std::path::Path::new(path))
            .map_err(|error| PendingError::from_fs(&error))?;
        let absolute = join_within(root, &rel);
        let meta = FileMeta::read(&absolute).map_err(|error| PendingError::from_fs(&error))?;
        // The digest is computed only for a regular file, and only when it is
        // small enough to be worth reading. A caller that needs certainty on a
        // large file asks for it explicitly rather than paying for it on every
        // stat.
        let sha256 = if meta.kind.is_regular_file() && meta.size <= 4 * 1024 * 1024 {
            hash_file(&absolute, &FsLimits::DEFAULT).ok()
        } else {
            None
        };
        Ok(HostResponse::FileStat {
            exists: meta.kind.exists(),
            kind: meta.kind.as_str().to_owned(),
            size: meta.size,
            modified_ms: meta.modified_ms,
            sha256,
        })
    }

    fn workspace_plan(
        &mut self,
        root: &std::path::Path,
        batch: serde_json::Value,
        policy: Option<serde_json::Value>,
    ) -> Result<HostResponse, PendingError> {
        let mut batch: MutationBatch = serde_json::from_value(batch)
            .map_err(|error| host_error("malformed_payload", format!("batch: {error}"), true))?;
        // The root on the wire request wins over any root inside the batch: the
        // caller that opened the session is the one entitled to say which tree
        // this host may look at.
        batch.root = root.to_path_buf();
        let policy = compile_policy(policy)?;
        let outcome = plan_batch(PlanInput {
            batch: &batch,
            policy: &policy,
            limits: self.limits,
        })?;
        Ok(HostResponse::Plan {
            plan: serde_json::to_value(&outcome)
                .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
        })
    }

    fn workspace_evaluate_policy(
        policy: serde_json::Value,
        paths: &[String],
        access: &str,
    ) -> Result<HostResponse, PendingError> {
        let access = match access {
            "read" => Access::Read,
            "write" => Access::Write,
            other => {
                return Err(host_error(
                    "malformed_payload",
                    format!("access {other:?} is not \"read\" or \"write\""),
                    true,
                ))
            }
        };
        let policy = compile_policy(Some(policy))?;
        let decisions =
            policy.decide_all(paths.iter().map(String::as_str).collect::<Vec<_>>(), access);
        let refused = decisions
            .iter()
            .filter(|decision| !decision.permitted)
            .count();
        Ok(HostResponse::PolicyVerdicts {
            decisions: serde_json::to_value(&decisions)
                .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
            refused,
        })
    }

    /// Plans and applies a batch as one all-or-nothing durable transaction.
    ///
    /// Planning happens here rather than being taken from the caller: a plan
    /// supplied over the wire is a plan the host cannot know was produced from
    /// the bytes currently on disk, and the whole safety story of the two-phase
    /// design is that the preconditions on the transaction come from a plan
    /// that read those exact bytes.
    fn workspace_apply(
        &mut self,
        root: &std::path::Path,
        batch: serde_json::Value,
        now_ms: i64,
    ) -> Result<HostResponse, PendingError> {
        if now_ms < 0 {
            return Err(host_error(
                "malformed_payload",
                "workspaceApply.nowMs must be non-negative",
                true,
            ));
        }
        // Planning and applying one mutation share the same lock. Locking only
        // the receipt append would allow two worker clones to plan against the
        // same old bytes and race their commits before either receipt existed.
        let mut receipts = self.receipts.lock().map_err(|_| {
            host_error(
                "mutation_runtime_poisoned",
                "workspace mutation lock was poisoned",
                false,
            )
        })?;
        let mut batch: MutationBatch = serde_json::from_value(batch)
            .map_err(|error| host_error("malformed_payload", format!("batch: {error}"), true))?;
        batch.root = root.to_path_buf();
        let policy = PathPolicy::allow_all();
        let outcome = plan_batch(PlanInput {
            batch: &batch,
            policy: &policy,
            limits: self.limits,
        })?;
        let Some(plan) = outcome.plan else {
            // Every refusal, not just the first: an agent that fixes one path
            // and resubmits, only to hit the next, burns a turn per path.
            let first = outcome
                .refusals
                .first()
                .map(|refusal| refusal.error.clone())
                .unwrap_or_else(|| {
                    WorkspaceError::new(
                        codevalanche_workspace_kernel::WorkspaceErrorCode::EmptyBatch,
                        "the batch produced neither a plan nor a refusal",
                    )
                });
            let mut wire = PendingError::from(first).0;
            wire.detail = format!(
                "{} ({} of {} edits refused)",
                wire.detail,
                outcome.refusals.len(),
                batch.edits.len()
            );
            return Err(PendingError(wire));
        };
        let plan_digest = plan.plan_sha256.clone();
        let applied = apply_plan(
            ApplyInput {
                plan: &plan,
                state_dir: root.join(".creator").join("mutations"),
                policy_revision: policy.revision(),
                fs_limits: FsLimits::DEFAULT,
                now_ms,
            },
            &mut receipts,
        )?;
        Ok(HostResponse::Applied {
            receipt: serde_json::to_value(&applied.receipt)
                .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
            plan_sha256: plan_digest,
        })
    }

    fn workspace_turn(
        &self,
        root: &std::path::Path,
        state_base: &std::path::Path,
        action: &str,
        id: Option<&str>,
        previous_id: Option<&str>,
        owner_pid: Option<u32>,
        custody_refs: Vec<codevalanche_host_api::request::WireAgentTurnCustodyRef>,
        dead_owner_pids: &[u32],
        now_ms: i64,
    ) -> Result<HostResponse, PendingError> {
        if now_ms < 0 || !root.is_absolute() || !state_base.is_absolute() {
            return Err(host_error("malformed_payload", "workspaceTurn requires absolute roots and a non-negative clock", true));
        }
        let store = codevalanche_fs_journal::turn::TurnStore::open(root, state_base)?;
        let turn_id = || id.ok_or_else(|| host_error("malformed_payload", "workspaceTurn action requires an id", true));
        let owner = owner_pid.unwrap_or(std::process::id());
        // The journal no longer records writer custody. The Node backend still
        // sends its custody actions until it is removed: they only answer the
        // turn (or the reference it prepared) and never gate recovery.
        let record = |id: &str| -> Result<serde_json::Value, PendingError> {
            let turn = store.list()?.into_iter().find(|t| t.id == id);
            serde_json::to_value(turn).map_err(|error| host_error("serialize_failed", error.to_string(), false))
        };
        let payload = match action {
            "prepareCustody" => {
                let reference = custody_refs.into_iter().next().ok_or_else(|| host_error("malformed_payload", "custody preparation requires one identity", true))?;
                serde_json::to_value(reference)
            },
            "bindCustody" | "authorizeCustody" => return Ok(HostResponse::AgentTurn { action: action.to_owned(), payload: record(turn_id()?)? }),
            "markCustodyUncontrolled" => serde_json::to_value(store.abandon(turn_id()?, now_ms)?),
            "begin" => serde_json::to_value(store.begin_with_owner(turn_id()?, now_ms, owner)?),
            "rekey" => serde_json::to_value(store.rekey(previous_id.ok_or_else(|| host_error("malformed_payload", "rekey requires its previous turn", true))?, turn_id()?, now_ms)?),
            "handoff" => serde_json::to_value(store.handoff(previous_id.ok_or_else(|| host_error("malformed_payload", "handoff requires its previous turn", true))?, turn_id()?, now_ms, owner)?),
            "finish" => serde_json::to_value(store.finish(turn_id()?, now_ms)?),
            "abandon" => serde_json::to_value(store.abandon(turn_id()?, now_ms)?),
            "undo" => serde_json::to_value(store.undo(turn_id()?, now_ms)?),
            "redo" => serde_json::to_value(store.redo(turn_id()?, now_ms)?),
            "list" => serde_json::to_value(store.list()?),
            // Nothing blocks recovery any more; Node still reads a `blocked` list.
            "preflight" => Ok(serde_json::json!({"interrupted": [], "completed": [], "active": [], "blocked": []})),
            "recover" => serde_json::to_value(store.recover_with_dead_owners(now_ms, dead_owner_pids)?).map(|mut report| { report["blocked"] = serde_json::json!([]); report }),
            "sweep" => serde_json::to_value(store.sweep(now_ms)?),
            _ => return Err(host_error("malformed_payload", "unknown workspaceTurn action", true)),
        }.map_err(|error| host_error("serialize_failed", error.to_string(), false))?;
        Ok(HostResponse::AgentTurn { action: action.to_owned(), payload })
    }

    fn workspace_recover(
        &self,
        root: &std::path::Path,
        state_dir: &std::path::Path,
        now_ms: i64,
    ) -> Result<HostResponse, PendingError> {
        // Recovery observes and changes the same journal/state files as apply,
        // so it shares the mutation serialization seam even though it does not
        // append to the in-memory receipt chain itself.
        let _mutation = self.receipts.lock().map_err(|_| {
            host_error(
                "mutation_runtime_poisoned",
                "workspace mutation lock was poisoned",
                false,
            )
        })?;
        let report = recover_workspace(root, state_dir, now_ms, &FsLimits::DEFAULT)?;
        let clean = report.is_clean();
        Ok(HostResponse::Recovered {
            report: serde_json::to_value(&report)
                .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
            clean,
        })
    }

    /// Publishes one payload through the existing contained filesystem
    /// authority, then durably flushes the directory entry through the journal
    /// crate's platform-specific sync primitive.
    fn fs_borrow_offer(&self, offer: serde_json::Value) -> Result<HostResponse, PendingError> {
        let validated = crate::borrowed_guard_win::validate_offer(offer)
            .map_err(|reason| host_error("borrow_invalid", reason, false))?;
        let state_key = borrowed_state_key(&validated.resource, &validated.operation_id);
        let mut state = self.borrowed.lock().map_err(|_| {
            host_error(
                "borrow_poisoned",
                "borrowed operation state was poisoned",
                false,
            )
        })?;
        if let Some(receipt) = state.receipts.get(&state_key) {
            if receipt.offer_sha256 != validated.offer_sha256 {
                return Err(host_error(
                    "borrow_replay_conflict",
                    "operation id was already committed with different offer bytes",
                    false,
                ));
            }
            return Ok(receipt.accepted_response.clone());
        }
        if let Some(existing) = state.accepted.get(&state_key) {
            if existing.offer_sha256 != validated.offer_sha256 {
                return Err(host_error(
                    "borrow_replay_conflict",
                    "operation id was already accepted with different offer bytes",
                    false,
                ));
            }
            return Ok(existing.accepted_response.clone());
        }
        if let Some(executing) = state.executing.get(&state_key) {
            if executing.offer_sha256 != validated.offer_sha256 {
                return Err(host_error(
                    "borrow_replay_conflict",
                    "operation id is executing with different offer bytes",
                    false,
                ));
            }
            return Ok(executing.accepted_response.clone());
        }
        if state.borrowed_history_saturated() {
            return Err(host_error(
                "borrow_history_saturated",
                "bounded borrowed-operation history is saturated; fresh admission is disabled",
                false,
            ));
        }
        if state.was_borrowed_operation(&state_key)
            || state.was_borrowed_operation(&validated.operation_id)
        {
            return Err(host_error(
                "borrow_retired_or_history_collision",
                "operation id was retired or collided with bounded history",
                false,
            ));
        }
        if state.accepted.len() + state.executing.len() >= MAX_ACCEPTED_BORROWS {
            return Err(host_error(
                "borrow_capacity",
                "accepted borrowed operation capacity is full",
                false,
            ));
        }
        let accepted_response = HostResponse::BorrowAccepted {
            operation_id: validated.operation_id.clone(),
            pid: std::process::id(),
            birth: crate::borrowed_guard_win::process_birth(std::process::id())
                .map_err(|reason| host_error("borrow_identity", reason, false))?,
            anchor_identity: validated.anchor_identity,
            request_sha256: validated.request_sha256.clone(),
            protocol_sha256: validated.protocol_sha256,
        };
        state.accepted.insert(
            state_key,
            AcceptedBorrow {
                handles: validated.handles,
                request: validated.request,
                offer_sha256: validated.offer_sha256,
                request_sha256: validated.request_sha256,
                accepted_response: accepted_response.clone(),
            },
        );
        Ok(accepted_response)
    }

    fn fs_borrow_commit(
        &mut self,
        operation_id: &str,
        request_sha256: &str,
    ) -> Result<HostResponse, PendingError> {
        validate_borrow_identity(operation_id, request_sha256)?;
        let accepted = {
            let mut state = self.borrowed.lock().map_err(|_| {
                host_error(
                    "borrow_poisoned",
                    "borrowed operation state was poisoned",
                    false,
                )
            })?;
            let receipt_keys = state
                .receipts
                .iter()
                .filter(|(key, receipt)| {
                    borrowed_key_operation_id(key) == operation_id
                        && receipt.request_sha256 == request_sha256
                })
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            if receipt_keys.len() > 1 {
                return Err(host_error(
                    "borrow_replay_conflict",
                    "operation id and request digest are ambiguous across resources",
                    false,
                ));
            }
            if let Some(key) = receipt_keys.first() {
                let receipt = state.receipts.get(key).expect("receipt key was present");
                return receipt.result.clone();
            }
            let executing_keys = state
                .executing
                .iter()
                .filter(|(key, executing)| {
                    borrowed_key_operation_id(key) == operation_id
                        && executing.request_sha256 == request_sha256
                })
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            if executing_keys.len() > 1 {
                return Err(host_error(
                    "borrow_replay_conflict",
                    "operation id and request digest are ambiguous across resources",
                    false,
                ));
            }
            if !executing_keys.is_empty() {
                return Err(host_error(
                    "borrow_pending",
                    "the exact native commit is still executing",
                    false,
                ));
            }
            let accepted_keys = state
                .accepted
                .iter()
                .filter(|(key, accepted)| {
                    borrowed_key_operation_id(key) == operation_id
                        && accepted.request_sha256 == request_sha256
                })
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            if accepted_keys.len() > 1 {
                return Err(host_error(
                    "borrow_replay_conflict",
                    "operation id and request digest are ambiguous across resources",
                    false,
                ));
            }
            let Some(state_key) = accepted_keys.first().cloned() else {
                let operation_known = state
                    .receipts
                    .keys()
                    .chain(state.executing.keys())
                    .chain(state.accepted.keys())
                    .any(|key| borrowed_key_operation_id(key) == operation_id);
                if operation_known {
                    return Err(host_error(
                        "borrow_replay_conflict",
                        "operation id exists with a different request digest",
                        false,
                    ));
                }
                if state.was_borrowed_operation_in_any_resource(operation_id) {
                    return Err(host_error(
                        "borrow_retired_or_history_collision",
                        "operation id was retired or collided with bounded history",
                        false,
                    ));
                }
                return Err(host_error(
                    "borrow_unknown",
                    "no accepted or committed borrowed operation has this id",
                    false,
                ));
            };
            let accepted = state
                .accepted
                .remove(&state_key)
                .expect("accepted operation was present");
            state.executing.insert(
                state_key.clone(),
                ExecutingBorrow {
                    offer_sha256: accepted.offer_sha256.clone(),
                    request_sha256: accepted.request_sha256.clone(),
                    accepted_response: accepted.accepted_response.clone(),
                },
            );
            (state_key, accepted)
        };

        let (state_key, mut accepted) = accepted;

        // `accepted` owns every duplicated handle. Keep it on this stack while
        // the incumbent synchronous stage/flush/rename/directory-sync runs.
        let underlying = match &accepted.request {
            HostRequest::FsLocalPrefixCacheCommit(request) => {
                crate::local_prefix_cache_commit_win::execute(request, &mut accepted.handles)
                    .map_err(|error| host_error(error.code, error.detail, error.caller_fixable))
            }
            _ => self.handle(accepted.request.clone()),
        };
        let result = underlying.map(|response| {
            let receipt_sha256 = borrowed_receipt_sha256(operation_id, request_sha256, &response);
            HostResponse::BorrowCommitted {
                operation_id: operation_id.to_owned(),
                request_sha256: request_sha256.to_owned(),
                receipt_sha256,
                response: Box::new(response),
            }
        });
        let receipt = BorrowReceipt {
            offer_sha256: accepted.offer_sha256,
            request_sha256: accepted.request_sha256,
            accepted_response: accepted.accepted_response,
            result: result.clone(),
        };
        let mut state = self.borrowed.lock().map_err(|_| {
            host_error(
                "borrow_poisoned",
                "borrowed operation receipt state was poisoned after execution",
                false,
            )
        })?;
        state.executing.remove(&state_key);
        state.remember_borrowed_operation(&state_key);
        state.receipts.insert(state_key.clone(), receipt);
        state.receipt_order.push_back(state_key);
        while state.receipt_order.len() > MAX_BORROW_RECEIPTS {
            if let Some(expired) = state.receipt_order.pop_front() {
                state.receipts.remove(&expired);
            }
        }
        drop(state);
        result
    }

    fn fs_write_atomic(
        target: &std::path::Path,
        content: &str,
        encoding: &str,
        retain_staging: bool,
    ) -> Result<HostResponse, PendingError> {
        if !target.is_absolute() {
            return Err(host_error(
                "malformed_payload",
                "fsWriteAtomic.path must be absolute",
                true,
            ));
        }
        let bytes = match encoding {
            "utf8" => content.as_bytes().to_vec(),
            "base64" => {
                codevalanche_native_protocol::bulk::base64_decode(content).map_err(|error| {
                    host_error(
                        "malformed_payload",
                        format!("fsWriteAtomic.content is not canonical base64: {error}"),
                        true,
                    )
                })?
            }
            other => {
                return Err(host_error(
                    "malformed_payload",
                    format!("fsWriteAtomic.encoding {other:?} is not utf8 or base64"),
                    true,
                ))
            }
        };

        let parent = target.parent().ok_or_else(|| {
            host_error(
                "malformed_payload",
                "fsWriteAtomic.path has no parent directory",
                true,
            )
        })?;
        if retain_staging && std::env::var("NODE_ENV").as_deref() != Ok("test") {
            return Err(host_error(
                "test_seam_forbidden",
                "fsWriteAtomic.retainStaging is available only under NODE_ENV=test",
                false,
            ));
        }
        let target_meta = FileMeta::read(target).map_err(|error| PendingError::from_fs(&error))?;
        if target_meta.kind.exists() && target_meta.kind != FileKind::File {
            return Err(PendingError::from_fs(
                &codevalanche_fs_journal::FsError::new(
                    codevalanche_fs_journal::FsErrorCode::WrongKind,
                    format!(
                        "atomic target is a {}, not a file or absent path",
                        target_meta.kind.as_str()
                    ),
                )
                .with_path(target),
            ));
        }
        if target_meta.read_only {
            return Err(PendingError::from_fs(
                &codevalanche_fs_journal::FsError::new(
                    codevalanche_fs_journal::FsErrorCode::PermissionDenied,
                    "EACCES: atomic target is read-only",
                )
                .with_path(target),
            ));
        }
        let mut grant_root = parent;
        while !grant_root.exists() {
            grant_root = grant_root.parent().ok_or_else(|| {
                host_error(
                    "malformed_payload",
                    "fsWriteAtomic.path has no existing ancestor",
                    true,
                )
            })?;
        }
        let relative = target
            .strip_prefix(grant_root)
            .map_err(|_| {
                host_error(
                    "malformed_payload",
                    "atomic target escaped its ancestor",
                    true,
                )
            })?
            .to_string_lossy()
            .into_owned();
        let grant = FsGrant::new(grant_root, GrantMode::ReadWrite)
            .map_err(|error| containment_refusal(&relative, &error))?;
        let filesystem = ContainedFs::open(grant);
        let staged = filesystem
            .stage_write(&relative, &bytes)
            .map_err(|error| containment_refusal(&relative, &error))?;
        pause_share_lease_test_boundary(parent, "after-stage")?;
        if retain_staging {
            std::mem::forget(staged);
            return Ok(HostResponse::AtomicStaged { bytes: bytes.len() });
        }
        staged
            .commit()
            .map_err(|error| containment_refusal(&relative, &error))?;
        pause_share_lease_test_boundary(parent, "after-commit")?;
        Ok(HostResponse::AtomicWritten { bytes: bytes.len() })
    }

    fn fs_local_prefix_cache_commit_dormant(
        request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
    ) -> Result<HostResponse, PendingError> {
        crate::local_prefix_cache_commit_win::validate_dormant_request(request)
            .map_err(|reason| host_error("local_prefix_cache_request_invalid", reason, true))?;
        Err(host_error(
            "local_prefix_cache_disconnected",
            "local prefix-cache custody is source-only; durable effects and vendor connection remain disabled",
            false,
        ))
    }

    fn fs_sweep_atomic_temps(
        root: &std::path::Path,
        stale_before_ms: i64,
    ) -> Result<HostResponse, PendingError> {
        if !root.is_absolute() || stale_before_ms < 0 {
            return Err(host_error(
                "malformed_payload",
                "fsSweepAtomicTemps requires an absolute root and non-negative staleBeforeMs",
                true,
            ));
        }
        let report = sweep_atomic_temp_files(root, stale_before_ms)
            .map_err(|error| PendingError::from_fs(&error))?;
        Ok(HostResponse::AtomicTempsSwept {
            removed_paths: report.removed_paths,
        })
    }

    fn fs_lock_try_acquire(
        &self,
        path: &std::path::Path,
        stale_ms: u64,
        now_ms: i64,
    ) -> Result<HostResponse, PendingError> {
        validate_file_lock_path_and_time(path, stale_ms, now_ms)?;
        let parent = path.parent().ok_or_else(|| {
            host_error(
                "malformed_payload",
                "fsLockTryAcquire.path has no parent",
                true,
            )
        })?;
        std::fs::create_dir_all(parent).map_err(|error| {
            host_error(
                "lock_parent_unavailable",
                format!("could not create lock parent {}: {error}", parent.display()),
                false,
            )
        })?;
        let Some(guard) = try_acquire_directory(path, now_ms, stale_ms)
            .map_err(|error| PendingError::from_fs(&error))?
        else {
            return Ok(HostResponse::LockBusy);
        };
        let sequence = self.next_file_lock_id.fetch_add(1, Ordering::Relaxed);
        let lease_id = format!("fs-lock-{}-{sequence}", std::process::id());
        let mut leases = self.file_locks.lock().map_err(|_| {
            host_error(
                "lock_runtime_poisoned",
                "file-lock lease map was poisoned",
                false,
            )
        })?;
        leases.insert(lease_id.clone(), guard);
        Ok(HostResponse::LockAcquired { lease_id })
    }

    fn fs_lock_heartbeat(&self, lease_id: &str, now_ms: i64) -> Result<HostResponse, PendingError> {
        validate_lease_id(lease_id)?;
        if now_ms < 0 {
            return Err(host_error(
                "malformed_payload",
                "fsLockHeartbeat.nowMs must be non-negative",
                true,
            ));
        }
        let mut leases = self.file_locks.lock().map_err(|_| {
            host_error(
                "lock_runtime_poisoned",
                "file-lock lease map was poisoned",
                false,
            )
        })?;
        let guard = leases.get_mut(lease_id).ok_or_else(|| {
            host_error(
                "lock_lease_unknown",
                "the file-lock lease is absent from this host session",
                false,
            )
        })?;
        guard
            .heartbeat(now_ms)
            .map_err(|error| PendingError::from_fs(&error))?;
        Ok(HostResponse::LockHeartbeat {
            lease_id: lease_id.to_owned(),
        })
    }

    fn fs_lock_release(&self, lease_id: &str) -> Result<HostResponse, PendingError> {
        validate_lease_id(lease_id)?;
        let guard = self
            .file_locks
            .lock()
            .map_err(|_| {
                host_error(
                    "lock_runtime_poisoned",
                    "file-lock lease map was poisoned",
                    false,
                )
            })?
            .remove(lease_id)
            .ok_or_else(|| {
                host_error(
                    "lock_lease_unknown",
                    "the file-lock lease is absent from this host session",
                    false,
                )
            })?;
        guard
            .release()
            .map_err(|error| PendingError::from_fs(&error))?;
        Ok(HostResponse::LockReleased {
            lease_id: lease_id.to_owned(),
        })
    }

    fn walk_options(
        &self,
        root: &std::path::Path,
        extra_ignores: &[String],
        use_workspace_ignore_files: bool,
    ) -> Result<WalkOptions, PendingError> {
        let mut options = WalkOptions::for_root(root, use_workspace_ignore_files)?;
        if !extra_ignores.is_empty() {
            // Layered on top of the floor and the repository's own rules, never
            // in place of them: a caller adding one exclusion must not silently
            // un-ignore `node_modules`.
            let extra = IgnoreRules::parse(&extra_ignores.join("\n"), "", &self.index_limits)?;
            options.ignore.extend(extra)?;
        }
        Ok(options)
    }

    fn index_walk(
        &mut self,
        root: &std::path::Path,
        ignore: &[String],
        max_entries: Option<usize>,
        hash_content: bool,
    ) -> Result<HostResponse, PendingError> {
        let mut limits = self.index_limits;
        if let Some(cap) = max_entries {
            // The caller may only tighten the envelope. Letting a request widen
            // it would make the host's bound a suggestion.
            limits.max_entries = limits.max_entries.min(cap);
        }
        let mut options = self.walk_options(root, ignore, false)?;
        options.hash_content = hash_content;
        let report = walk(root, &options, &limits)?;
        Ok(catalog_response(&report))
    }

    fn index_refresh(
        &mut self,
        root: &std::path::Path,
        previous: serde_json::Value,
    ) -> Result<HostResponse, PendingError> {
        let previous: Catalog = serde_json::from_value(previous)
            .map_err(|error| host_error("malformed_payload", format!("catalog: {error}"), true))?;
        let options = self.walk_options(root, &[], false)?;
        let (_, delta) = refresh(root, &previous, &options, &self.index_limits)?;
        Ok(HostResponse::CatalogDelta {
            added: delta.added.iter().map(wire_entry).collect(),
            changed: delta.changed.iter().map(wire_entry).collect(),
            removed: delta.removed,
        })
    }

    fn index_grep(
        &mut self,
        root: &std::path::Path,
        needle: &WireNeedle,
        include: &[String],
        exclude: &[String],
        execution: IndexGrepExecutionOptions,
    ) -> Result<HostResponse, PendingError> {
        let IndexGrepExecutionOptions {
            max_matches,
            max_matches_per_file,
            whole_word,
            use_workspace_ignore_files,
        } = execution;
        // The catalog is rebuilt for the search rather than cached across
        // requests: a stale catalog would make the search skip a file the user
        // just created, and this crate's whole posture is that a stale answer is
        // worse than a slow one.
        let options = self.walk_options(root, &[], use_workspace_ignore_files)?;
        let report = walk(root, &options, &self.index_limits)?;
        let request = GrepRequest {
            needle: match needle {
                WireNeedle::Literal {
                    text,
                    case_insensitive,
                } => GrepNeedle::Literal {
                    text: text.clone(),
                    case_insensitive: *case_insensitive,
                },
                WireNeedle::Regex {
                    pattern,
                    case_insensitive,
                    multi_line,
                } => GrepNeedle::Regex {
                    pattern: pattern.clone(),
                    case_insensitive: *case_insensitive,
                    multi_line: *multi_line,
                },
            },
            include: include.to_vec(),
            exclude: exclude.to_vec(),
            max_matches,
            max_matches_per_file,
            whole_word,
            ..GrepRequest::default()
        };
        let found = grep_catalog(root, &report.catalog, &request, &self.index_limits)?;
        Ok(HostResponse::FileMatches {
            files: found
                .files
                .iter()
                .map(|file| WireFileMatches {
                    path: file.path.clone(),
                    matches: file
                        .matches
                        .iter()
                        .map(|found| WireMatch {
                            start: found.start,
                            end: found.end,
                            line: found.line,
                            column: found.column,
                            utf16_start: found.utf16_start,
                            utf16_end: found.utf16_end,
                            utf16_column: found.utf16_column,
                            text: codevalanche_host_api::response::truncate_match_text(&found.text),
                        })
                        .collect(),
                    truncated: file.truncated,
                })
                .collect(),
            total_matches: found.total_matches,
            truncated: found.truncated,
        })
    }

    /// Which files contain a needle. No match caps, and the completeness of
    /// the walk itself is carried through rather than dropped: a directory the
    /// walk could not open becomes an error the caller can refuse on, not a
    /// shorter list presented as the whole answer.
    fn index_candidates(
        &mut self,
        root: &std::path::Path,
        needle: &WireNeedle,
        include: &[String],
        exclude: &[String],
        whole_word: bool,
        use_workspace_ignore_files: bool,
    ) -> Result<HostResponse, PendingError> {
        let options = self.walk_options(root, &[], use_workspace_ignore_files)?;
        let report = walk(root, &options, &self.index_limits)?;
        let found = find_candidate_paths(
            root,
            &report.catalog,
            &wire_needle_to_grep(needle),
            include,
            exclude,
            whole_word,
            &self.index_limits,
        )?;
        // The WALK's own incompleteness is folded in here. A catalog that hit
        // its entry budget, or a directory that could not be listed, makes the
        // candidate list short for a reason that has nothing to do with the
        // needle — and a caller reading only the search's own flags would never
        // learn of it.
        //
        // The walk's errors go to `errors` and NOT to `unscanned`, deliberately:
        // a directory that could not be listed removes an unknown number of
        // unnamed files, which is the one shape a caller cannot repair by
        // reading something itself.
        let mut errors = found.errors;
        errors.extend(report.errors.iter().map(std::string::ToString::to_string));
        Ok(HostResponse::CandidatePaths {
            paths: found.paths,
            files_searched: found.files_searched,
            files_skipped: found.files_skipped,
            truncated: found.truncated || report.catalog.truncated,
            unscanned: found
                .unscanned
                .into_iter()
                .map(|skip| WireUnscannedPath {
                    path: skip.path,
                    reason: skip.reason,
                    detail: skip.detail,
                })
                .collect(),
            errors,
        })
    }

    fn index_conversation_search(
        messages: &[WireConversationSearchMessage],
        query: &str,
        offset: usize,
        limit: usize,
    ) -> Result<HostResponse, PendingError> {
        let messages = messages
            .iter()
            .map(|message| ConversationSearchMessage {
                id: message.id.clone(),
                conversation_id: message.conversation_id.clone(),
                role: message.role.clone(),
                created_at: message.created_at.clone(),
                title: message.title.clone(),
                body: message.body.clone(),
            })
            .collect::<Vec<_>>();
        let page = search_conversation_messages(&messages, query, offset, limit)?;
        Ok(HostResponse::ConversationSearch {
            results: page
                .results
                .into_iter()
                .map(|hit| WireConversationSearchHit {
                    conversation_id: hit.conversation_id,
                    message_id: hit.message_id,
                    role: hit.role,
                    created_at: hit.created_at,
                    snippet: hit.snippet,
                    snippet_match_start: hit.snippet_match_start,
                    snippet_match_length: hit.snippet_match_length,
                })
                .collect(),
            next_offset: page.next_offset,
            total_matches: page.total_matches,
        })
    }

    fn index_symbols(
        &mut self,
        root: &std::path::Path,
        path: Option<&str>,
    ) -> Result<HostResponse, PendingError> {
        let options = self.walk_options(root, &[], false)?;
        let report = walk(root, &options, &self.index_limits)?;
        let mut symbols: Vec<WireSymbol> = Vec::new();
        let mut truncated = false;
        for entry in report.catalog.files() {
            if let Some(only) = path {
                if entry.path != only {
                    continue;
                }
            }
            let Some(extension) = entry.extension() else {
                continue;
            };
            let absolute = root.join(&entry.path);
            let Ok(bytes) = std::fs::read(&absolute) else {
                continue;
            };
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            let found = extract_symbols(&text, &extension, &self.index_limits)?;
            for symbol in found {
                if symbols.len() >= self.index_limits.max_search_matches {
                    truncated = true;
                    break;
                }
                symbols.push(WireSymbol {
                    path: entry.path.clone(),
                    name: symbol.name,
                    kind: symbol_kind_name(symbol.kind).to_owned(),
                    line: symbol.line,
                });
            }
            if truncated {
                break;
            }
        }
        Ok(HostResponse::Symbols { symbols, truncated })
    }

    fn text_diff(
        &self,
        old: &str,
        new: &str,
        options: codevalanche_host_api::request::WireDiffPresentation,
    ) -> Result<HostResponse, PendingError> {
        let options = diff_options(options);
        let old_lines = split_lines(old);
        let new_lines = split_lines(new);
        let (ops, stats) = if options.patience {
            codevalanche_text_core::diff::diff_lines_patience(
                &old_lines,
                &new_lines,
                &options,
                &self.limits,
            )?
        } else {
            codevalanche_text_core::diff::diff_lines_with(
                &old_lines,
                &new_lines,
                &options,
                &self.limits,
            )?
        };
        let serialized: Vec<DiffOp> = ops;
        Ok(HostResponse::Diff {
            ops: serde_json::to_value(&serialized)
                .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
            equal_lines: stats.equal_lines,
            inserted_lines: stats.inserted_lines,
            deleted_lines: stats.deleted_lines,
            degraded: stats.degraded,
        })
    }

    fn text_format_patch(
        &self,
        old_path: &str,
        new_path: &str,
        old: &str,
        new: &str,
        options: codevalanche_host_api::request::WireDiffPresentation,
    ) -> Result<HostResponse, PendingError> {
        let options = diff_options(options);
        let old_lines = split_lines(old);
        let new_lines = split_lines(new);
        let (ops, _) = if options.patience {
            codevalanche_text_core::diff::diff_lines_patience(
                &old_lines,
                &new_lines,
                &options,
                &self.limits,
            )?
        } else {
            codevalanche_text_core::diff::diff_lines_with(
                &old_lines,
                &new_lines,
                &options,
                &self.limits,
            )?
        };
        let hunks = group_hunks(&ops, &old_lines, &new_lines, &options, &self.limits)?;
        let count = hunks.len();
        let diff = UnifiedDiff {
            header: FileHeader::new(old_path, new_path),
            hunks,
            // A document that does not end in a newline must say so, or the
            // patch silently adds one when it is applied.
            no_newline_at_eof_old: !old.is_empty() && !old.ends_with('\n'),
            no_newline_at_eof_new: !new.is_empty() && !new.ends_with('\n'),
        };
        Ok(HostResponse::Patch {
            diff: format_unified_diff(&diff),
            hunks: count,
        })
    }

    fn text_apply_patch(
        &self,
        target: &str,
        diff: &str,
        max_fuzz_lines: usize,
        max_offset_lines: usize,
    ) -> Result<HostResponse, PendingError> {
        let parsed = parse_unified_diff(diff, &self.limits)?;
        let options = ApplyOptions {
            max_fuzz_lines,
            max_offset_lines,
            ..ApplyOptions::DEFAULT
        };
        let outcome = apply_unified_diff(target, &parsed, &options, &self.limits)?;
        Ok(HostResponse::PatchApplied {
            text: outcome.text,
            applied: outcome.applied,
            rejected: outcome.rejected,
            applications: serde_json::to_value(&outcome.applications)
                .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
        })
    }

    fn text_search(
        &self,
        subject: &str,
        needle: &WireNeedle,
        max_matches: Option<usize>,
        whole_word: bool,
    ) -> Result<HostResponse, PendingError> {
        let index = LineIndex::build(subject, &self.limits)?;
        let mut scan = match needle {
            WireNeedle::Literal {
                text,
                case_insensitive,
            } => {
                let options = SearchOptions {
                    // The request cap is imposed after whole-word filtering.
                    // Capping candidates before filtering can hide a later
                    // valid word and make a capped response look truthful.
                    max_matches: usize::MAX,
                    ..SearchOptions::default()
                };
                // The product's fold, not the kernel's ASCII one, and applied to
                // both sides. It does NOT preserve byte length — twenty-six BMP
                // capitals shrink or grow when lowered — so the spans it finds
                // are in the folded subject's coordinates and are put back into
                // the original's before `wire_match` slices the subject with
                // them. Skipping that step returns offsets that look ordinary
                // and name the wrong bytes.
                let folded_subject = case_insensitive
                    .then(|| codevalanche_index_core::fold::parity_fold_mapped(subject));
                let folded_needle = case_insensitive
                    .then(|| codevalanche_index_core::fold::parity_fold_mapped(text));
                let mut scan = literal::find_all_with(
                    folded_subject.as_deref().unwrap_or(subject),
                    folded_needle.as_deref().unwrap_or(text),
                    &options,
                    &self.limits,
                )?;
                if let Some(folded) = folded_subject.as_ref() {
                    folded.restore_original_spans(&mut scan.matches);
                }
                scan
            }
            WireNeedle::Regex {
                pattern,
                case_insensitive,
                multi_line,
            } => {
                let options = RegexOptions {
                    case_insensitive: *case_insensitive,
                    multi_line: *multi_line,
                    ..RegexOptions::default()
                };
                let compiled = compile_regex(pattern, &options, &self.limits)?;
                compiled.find_all(subject, &self.limits)?
            }
        };
        if whole_word {
            scan.matches
                .retain(|found| literal::is_whole_word(subject, found.span.start, found.span.end));
        }
        let cap = max_matches.unwrap_or(usize::MAX);
        let truncated = !scan.is_complete() || scan.matches.len() > cap;
        let matches: Vec<WireMatch> = scan
            .matches
            .iter()
            .take(cap)
            .scan(Utf16Wire::default(), |utf16, found| {
                Some(wire_match(subject, &index, found.span, utf16))
            })
            .collect();
        Ok(HostResponse::Matches {
            matches,
            truncated,
            steps: scan.steps,
        })
    }

    fn text_search_batch(
        &self,
        subjects: &[String],
        needle: &WireNeedle,
        max_matches: usize,
        whole_word: bool,
    ) -> Result<HostResponse, PendingError> {
        if subjects.len() > 4 || subjects.iter().map(String::len).sum::<usize>() > 1_048_576
            || max_matches > 50 {
            return Err(TextError::limit_exceeded(
                "text search batch exceeds four subjects, 1 MiB, or 50 matches per subject"
            ).into());
        }
        let mut files = Vec::with_capacity(subjects.len());
        let mut total_matches = 0;
        let mut any_truncated = false;
        for (index, subject) in subjects.iter().enumerate() {
            let HostResponse::Matches { matches, truncated, .. } =
                self.text_search(subject, needle, Some(max_matches), whole_word)?
                else { unreachable!("text_search only returns Matches") };
            total_matches += matches.len();
            any_truncated |= truncated;
            files.push(WireFileMatches { path: index.to_string(), matches, truncated });
        }
        Ok(HostResponse::FileMatches { files, total_matches, truncated: any_truncated })
    }
    fn text_apply_edits(
        &self,
        subject: &str,
        wire_edits: &[WireTextEdit],
    ) -> Result<HostResponse, PendingError> {
        let mut unique: Vec<&WireTextEdit> = Vec::with_capacity(wire_edits.len());
        for edit in wire_edits {
            if !unique.contains(&edit) {
                unique.push(edit);
            }
        }
        let edits: Vec<ReplaceEdit> = unique
            .iter()
            .map(|edit| {
                ReplaceEdit::new(
                    codevalanche_text_core::ByteSpan::new(edit.start, edit.end),
                    edit.replacement.clone(),
                )
            })
            .collect();

        // Check the batch mechanics before inspecting `expected`, so a bad byte
        // span is never blurred into a stale-document refusal.
        let previews = replace::preview_edits(subject, &edits, &self.limits)?;
        for edit in unique {
            let actual = &subject[edit.start..edit.end];
            if actual != edit.expected {
                return Err(TextError::new(
                    TextErrorCode::StaleBaseline,
                    format!(
                        "edit {}..{} expected {:?}, found {:?}",
                        edit.start, edit.end, edit.expected, actual
                    ),
                )
                .at_offset(edit.start)
                .into());
            }
        }
        let text = replace::apply_edits(subject, &edits, &self.limits)?;
        Ok(HostResponse::Replaced {
            text,
            replaced: edits.len(),
            truncated: false,
            previews: serde_json::to_value(&previews)
                .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
        })
    }

    fn text_replace(
        &self,
        subject: &str,
        needle: &WireNeedle,
        replacement: &str,
        occurrence: &str,
        preview_only: bool,
    ) -> Result<HostResponse, PendingError> {
        let occurrence = parse_occurrence(occurrence)?;
        let mut request = ReplaceRequest {
            needle: match needle {
                WireNeedle::Literal {
                    text,
                    case_insensitive,
                } => {
                    // Refused, not ignored. A replace asked to fold case and
                    // silently given an exact one answers a different question
                    // than the caller asked, and the caller finds out by reading
                    // a diff that is missing edits it expected.
                    if *case_insensitive {
                        return Err(host_error(
                            "not_implemented",
                            "case-insensitive replace is not implemented; the fold is defined for                              search only, and applying it to a replace would have to decide what                              case the replacement takes",
                            true,
                        ));
                    }
                    Needle::Literal(text.clone())
                }
                WireNeedle::Regex { pattern, .. } => Needle::Regex(pattern.clone()),
            },
            replacement: replacement.to_owned(),
            occurrence,
            ..ReplaceRequest::default()
        };
        if let WireNeedle::Regex {
            case_insensitive,
            multi_line,
            ..
        } = needle
        {
            request.regex = RegexOptions {
                case_insensitive: *case_insensitive,
                multi_line: *multi_line,
                ..RegexOptions::default()
            };
        }

        if preview_only {
            let previews = replace::preview(subject, &request, &self.limits)?;
            return Ok(HostResponse::Replaced {
                // Preview does not produce a document; echoing the subject
                // unchanged is the honest answer, and `replaced: 0` says the
                // caller has not asked for anything to happen yet.
                text: subject.to_owned(),
                replaced: 0,
                truncated: false,
                previews: serde_json::to_value(&previews)
                    .map_err(|error| host_error("serialize_failed", error.to_string(), false))?,
            });
        }

        let outcome = replace::replace(subject, &request, &self.limits)?;
        Ok(HostResponse::Replaced {
            text: outcome.text,
            replaced: outcome.replaced,
            truncated: outcome.truncated,
            previews: serde_json::Value::Array(Vec::new()),
        })
    }
}

/// Parses the wire spelling of an occurrence selector.
///
/// The wire form is a string rather than a tagged object because it travels in
/// a hand-written client and `"onlyOne"` is easier to get right than a nested
/// object. An unrecognized selector is refused rather than defaulted: silently
/// treating a typo as `first` would edit a different region than the caller
/// asked for.
fn parse_occurrence(raw: &str) -> Result<Occurrence, PendingError> {
    match raw {
        "first" => Ok(Occurrence::First),
        "last" => Ok(Occurrence::Last),
        "all" => Ok(Occurrence::All),
        "onlyOne" => Ok(Occurrence::OnlyOne),
        other => {
            if let Some(rest) = other.strip_prefix("nth:") {
                if let Ok(index) = rest.parse::<usize>() {
                    return Ok(Occurrence::Nth(index));
                }
            }
            Err(host_error(
                "malformed_payload",
                format!("occurrence {other:?} is not one of first, last, all, onlyOne, or nth:<n>"),
                true,
            ))
        }
    }
}

#[cfg(test)]
#[path = "kernels_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "kernels_patch_eof_tests.rs"]
mod patch_eof_tests;

#[cfg(test)]
mod desktop_migration_tests {
    use super::*;

    #[test]
    fn desktop_migration_dispatch_returns_the_domain_result() {
        let mut kernels = Kernels::new();
        for (wire, result) in [
            (serde_json::json!({ "type": "desktopFeatureFlagsRead", "flagsPath": null, "environmentOverride": null, "remotelyDisabled": false }), "desktopFeatureFlags"),
            (serde_json::json!({ "type": "desktopFeatureFlagsWrite", "flagsPath": null, "environmentOverride": null, "remotelyDisabled": false, "body": "{}" }), "desktopFeatureFlags"),
            (serde_json::json!({ "type": "desktopThirdPartyNoticesRead", "cwd": "/must/not/exist" }), "desktopThirdPartyNotices"),
        ] {
            let request: HostRequest = serde_json::from_value(wire).expect("known request");
            let reply = serde_json::to_value(kernels.dispatch(RequestId(124), request)).unwrap();
            assert_eq!(reply["id"], 124);
            assert_eq!(reply["status"], "ok");
            assert_eq!(reply["result"], result);
            assert!(reply["response"]["status"].is_number());
            if result == "desktopFeatureFlags" {
                assert!(reply["response"]["bodyJson"].is_string());
                assert_eq!(reply["response"]["noStore"], true);
            } else {
                assert_eq!(reply["response"]["status"], 404);
                assert_eq!(reply["response"]["error"], "third_party_notices_unavailable");
            }
        }
    }
}

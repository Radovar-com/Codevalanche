//! FN-3's workspace mutation audit: the incumbent's sticky, observational
//! window over one native workspace run (`_runtimeWorkspaceMutationAudit.ts`,
//! `beginCodevalancheDesktopNativeWorkspaceObservation`).
//!
//! The audit describes which bytes were visible in this run's native diff. It
//! deliberately never says that this run authored those bytes. The verified
//! run-summary index is the only peer source (`RuntimeStore::run_summary_scopes`,
//! the native index the run host already holds); when it cannot be read the
//! overlap is "possible", sticky for the run, which keeps the audit correct
//! and makes Undo unavailable rather than wrong. Worker liveness is the
//! runtime's own `run_worker_active` (`isRunWorkerActive`).
//!
//! A window is opened with `begin` before the CLI launches and kept by run id;
//! `read_audit` closes it over the turn diff (`workspaceMutationAudit`) and
//! `undo_unavailable_marker` is `readUndoUnavailablePreimage`. A run read
//! without an opened window opens it at read time (`read_audit_native`): with
//! the peer facts read from the durable index rather than remembered, the
//! window still spans the run's recorded `run.started` to now.
use codevalanche_agent_runtime::runtime::{diffs, NativeRuntime};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, RwLock, Weak},
};

pub const NATIVE_WORKSPACE_OBSERVATION_FORMAT: &str = "codevalanche.native_workspace_observation.v1";
const UNDO_PREIMAGE_FORMAT: &str = "codevalanche.external_agent.undo_preimage.v1";
const ATTRIBUTION: &str = "workspace_observed_not_exclusive";
/// Open windows kept at once; the oldest is dropped first.
const MAX_OPEN_WINDOWS: usize = 64;

/// `CodevalancheAgentDurableRunSummary`, limited to the facts the window reads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunSummary {
    pub run_id: String,
    pub started_at: Option<String>,
    pub workspace_id: Option<String>,
    pub workspace_root_ref: Option<String>,
    pub last_ts: Option<String>,
    pub terminal: bool,
}
impl RunSummary {
    /// One row of `RuntimeStore::run_summary_scopes`; a row without a string
    /// run id is no summary.
    pub fn from_value(value: &Value) -> Option<Self> {
        let text = |key: &str| value[key].as_str().map(str::to_owned);
        Some(Self {
            run_id: text("runId")?,
            started_at: text("startedAt"),
            workspace_id: text("workspaceId"),
            workspace_root_ref: text("workspaceRootRef"),
            last_ts: text("lastTs"),
            terminal: value["terminal"] == true,
        })
    }
}

/// `CodevalancheDesktopWorkspaceMutationSummarySnapshot`.
#[derive(Clone, Debug)]
pub struct SummarySnapshot {
    /// True only for a complete snapshot taken from the verified durable index.
    pub verified: bool,
    pub summaries: Vec<RunSummary>,
    pub total_runs: usize,
}

pub type SnapshotReader = Arc<dyn Fn() -> Option<SummarySnapshot> + Send + Sync>;
/// None means worker liveness could not be established.
pub type WorkerLiveness = Arc<dyn Fn(&str) -> Option<bool> + Send + Sync>;
pub type Clock = Arc<dyn Fn() -> String + Send + Sync>;

/// `CodevalancheDesktopWorkspaceMutationObservationOptions`.
#[derive(Clone)]
pub struct ObservationOptions {
    pub run_id: String,
    pub workspace_id: String,
    pub execution_mode: Option<Value>,
    pub read_summary_snapshot: SnapshotReader,
    pub is_run_worker_active: Option<WorkerLiveness>,
    pub now: Option<Clock>,
}

/// One run's open window.
pub struct Observation {
    run_id: String,
    workspace_id: String,
    execution_mode: Option<Value>,
    options: ObservationOptions,
    sticky_possible: bool,
    captured_paths: Vec<String>,
    undo_safe: bool,
    sticky_confirmed_peers: HashSet<String>,
    workspace_path: Option<PathBuf>,
    start_snapshot: Option<SummarySnapshot>,
    current_at_start: Option<RunSummary>,
    current_start_path: Option<PathBuf>,
    started_at: Option<i64>,
}

enum Overlap {
    Confirmed(Vec<String>),
    None,
    Possible,
}

impl Observation {
    pub fn begin(run_id: &str, workspace_id: &str, workspace_root: &Path, options: ObservationOptions) -> Self {
        let run_id = js_trim(run_id).to_owned();
        let workspace_id = js_trim(workspace_id).to_owned();
        let execution_mode = options.execution_mode.as_ref().and_then(normalize_native_permission);
        let mut sticky_possible = run_id.is_empty()
            || workspace_id.is_empty()
            || run_id != js_trim(&options.run_id)
            || workspace_id != js_trim(&options.workspace_id)
            || execution_mode.is_none();
        let workspace_path = workspace_root.to_str().and_then(physical_workspace_path);
        let start_snapshot = read_complete_snapshot(&options.read_summary_snapshot);
        let current_at_start = start_snapshot
            .as_ref()
            .and_then(|s| s.summaries.iter().find(|summary| summary.run_id == run_id).cloned());
        let current_start_path = current_at_start.as_ref().and_then(|current| {
            physical_workspace_path(root_from_ref(current.workspace_root_ref.as_deref()).unwrap_or(""))
        });
        let started_at = current_at_start
            .as_ref()
            .and_then(|c| c.started_at.as_deref())
            .filter(|s| !s.is_empty())
            .and_then(read_timestamp);
        let scoped = start_snapshot.is_some()
            && workspace_path.is_some()
            && started_at.is_some()
            && current_at_start.as_ref().is_some_and(|c| c.workspace_id.as_deref() == Some(workspace_id.as_str()))
            && current_start_path.is_some()
            && current_start_path == workspace_path;
        if !scoped {
            sticky_possible = true;
        }
        let mut observation = Self {
            run_id,
            workspace_id,
            execution_mode,
            options,
            sticky_possible,
            captured_paths: vec![],
            undo_safe: false,
            sticky_confirmed_peers: HashSet::new(),
            workspace_path,
            start_snapshot,
            current_at_start,
            current_start_path,
            started_at,
        };
        if scoped {
            let started_at = observation.started_at.unwrap_or_default();
            let overlap = observation.resolve_overlap(
                started_at,
                started_at,
                &observation.start_snapshot.as_ref().map(|s| s.summaries.clone()).unwrap_or_default(),
            );
            observation.remember(overlap);
        }
        observation
    }

    fn remember(&mut self, overlap: Overlap) {
        match overlap {
            Overlap::Possible => self.sticky_possible = true,
            Overlap::Confirmed(peers) => self.sticky_confirmed_peers.extend(peers),
            Overlap::None => {}
        }
    }

    /// `readAudit`: the `workspaceMutationAudit` record, or None when this
    /// window cannot describe the diff (which also makes the overlap sticky).
    pub fn read_audit(&mut self, diff_artifact: &Value) -> Option<Value> {
        let content = diff_artifact["content"].as_str().unwrap_or("");
        let parsed = diffs::parse_paths(content);
        let parsed_ok = parsed["ok"] == true;
        let omitted = diff_artifact["omittedCreatedPaths"]
            .as_array()
            .map(|paths| paths.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>())
            .unwrap_or_default();
        let mut captured: Vec<String> = vec![];
        let parsed_paths = parsed["paths"].as_array().cloned().unwrap_or_default();
        for path in parsed_paths.iter().filter_map(Value::as_str).map(str::to_owned).chain(omitted) {
            if !captured.contains(&path) {
                captured.push(path);
            }
        }
        self.captured_paths = captured;
        self.undo_safe = false;
        if js_truthy(&diff_artifact["createdFilesUnfiltered"]) {
            self.sticky_possible = true;
        }

        let can_describe = !self.run_id.is_empty()
            && !self.workspace_id.is_empty()
            && self.execution_mode.is_some()
            && js_trim(&self.options.run_id) == self.run_id
            && js_trim(&self.options.workspace_id) == self.workspace_id
            && !js_truthy(&diff_artifact["unavailable"])
            && parsed_ok
            && (!self.captured_paths.is_empty() || js_trim(content).is_empty())
            && self.captured_paths.iter().all(|p| is_safe_relative_path(p));
        let window_end = read_timestamp(&match &self.options.now {
            Some(now) => now(),
            None => now_iso(),
        });
        let end_snapshot = read_complete_snapshot(&self.options.read_summary_snapshot);
        let current_at_end = end_snapshot
            .as_ref()
            .and_then(|s| s.summaries.iter().find(|summary| summary.run_id == self.run_id).cloned());
        let same_identity = matches!(
            (&self.current_at_start, &current_at_end),
            (Some(start), Some(end)) if same_summary_identity(start, end)
        );
        let window_ok = matches!((self.started_at, window_end), (Some(s), Some(e)) if e >= s);
        if self.start_snapshot.is_none()
            || end_snapshot.is_none()
            || self.workspace_path.is_none()
            || !same_identity
            || !window_ok
            || current_at_end.as_ref().is_some_and(|c| c.workspace_id.as_deref() != Some(self.workspace_id.as_str()))
        {
            self.sticky_possible = true;
        }
        if self.start_snapshot.is_some()
            && self.workspace_path.is_some()
            && self.current_start_path == self.workspace_path
            && self
                .current_at_start
                .as_ref()
                .is_some_and(|c| c.workspace_id.as_deref() == Some(self.workspace_id.as_str()))
            && same_identity
            && window_ok
        {
            if let Some(end) = &end_snapshot {
                let overlap = self.resolve_overlap(
                    self.started_at.unwrap_or_default(),
                    window_end.unwrap_or_default(),
                    &end.summaries,
                );
                self.remember(overlap);
            }
        }

        if !can_describe {
            self.sticky_possible = true;
            return None;
        }
        let hash = if self.captured_paths.is_empty() {
            Value::Null
        } else {
            json!(format!("{:x}", Sha256::digest(content.as_bytes())))
        };
        let overlap = if !self.sticky_confirmed_peers.is_empty() {
            let mut peers: Vec<String> = self.sticky_confirmed_peers.iter().cloned().collect();
            peers.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            Some(confirmed_overlap(&peers))
        } else if self.sticky_possible {
            Some(json!({
                "concurrent": "possible",
                "peerRunIds": [],
                "peerRunIdTotal": 0,
                "peerRunIdReturned": 0,
                "peerRunIdsTruncated": false,
                "attribution": ATTRIBUTION,
            }))
        } else {
            None
        };
        self.undo_safe = !self.sticky_possible && overlap.is_none() && !self.captured_paths.is_empty();
        let mut audit = json!({
            "format": NATIVE_WORKSPACE_OBSERVATION_FORMAT,
            "artifactId": format!("native-observation:{}", self.run_id),
            "workspaceId": self.workspace_id,
        });
        if let Some(mode) = &self.execution_mode {
            audit["executionMode"] = mode.clone();
        }
        audit["changedPaths"] = json!(self.captured_paths);
        audit["status"] = json!(if self.captured_paths.is_empty() { "no_changes" } else { "captured" });
        audit["diffSha256"] = hash;
        if let Some(overlap) = overlap {
            audit["overlap"] = overlap;
        }
        Some(audit)
    }

    /// `readUndoUnavailablePreimage`: the marker that makes Undo unavailable
    /// for a run whose captured bytes this window cannot call its own.
    pub fn undo_unavailable_marker(&self) -> Option<Value> {
        if self.undo_safe || self.captured_paths.is_empty() {
            return None;
        }
        Some(json!({
            "format": UNDO_PREIMAGE_FORMAT,
            "unrecoverablePaths": [self.captured_paths[0]],
            "files": [],
        }))
    }

    /// `resolveOverlap`.
    fn resolve_overlap(&self, started_at: i64, window_end: i64, summaries: &[RunSummary]) -> Overlap {
        let Some(workspace_path) = &self.workspace_path else {
            return Overlap::Possible;
        };
        let mut conflicts: HashSet<String> = HashSet::new();
        let mut possible = false;
        for peer in summaries {
            if peer.run_id == self.run_id {
                continue;
            }
            let peer_started_at = peer.started_at.as_deref().filter(|s| !s.is_empty()).and_then(read_timestamp);
            if peer_started_at.is_some_and(|at| at > window_end) {
                continue;
            }
            // A verified terminal end before this window excludes the peer without
            // needing its older start timestamp or resolving an unrelated old root.
            let last_ts = peer.last_ts.as_deref().and_then(read_timestamp);
            let terminal_at = if peer.terminal { last_ts } else { None };
            if terminal_at.is_some_and(|at| at < started_at) {
                continue;
            }
            // A non-terminal peer whose worker is verifiably gone stopped writing
            // at its last recorded event.
            let worker_active = if peer.terminal {
                None
            } else {
                self.options.is_run_worker_active.as_ref().and_then(|read| read(&peer.run_id))
            };
            let abandoned_at = if worker_active == Some(false) { last_ts } else { None };
            if abandoned_at.is_some_and(|at| at < started_at) {
                continue;
            }
            let peer_path = root_from_ref(peer.workspace_root_ref.as_deref()).and_then(physical_workspace_path);
            if let Some(peer_path) = &peer_path {
                if !(peer_path.starts_with(workspace_path) || workspace_path.starts_with(peer_path)) {
                    continue;
                }
            }
            let peer_workspace = peer.workspace_id.as_deref().map(js_trim).unwrap_or("");
            let Some(peer_started_at) = peer_started_at.filter(|_| peer_path.is_some() && !peer_workspace.is_empty())
            else {
                possible = true;
                continue;
            };
            let (peer_ended_at, certain) = if peer.terminal {
                match terminal_at {
                    Some(at) if at >= peer_started_at => (at, true),
                    _ => {
                        possible = true;
                        continue;
                    }
                }
            } else if let Some(at) = abandoned_at {
                if at < peer_started_at {
                    possible = true;
                    continue;
                }
                (at, true)
            } else {
                match worker_active {
                    None => {
                        possible = true;
                        continue;
                    }
                    Some(active) => (window_end, active),
                }
            };
            if peer_ended_at < started_at {
                continue;
            }
            if !certain {
                possible = true;
                continue;
            }
            conflicts.insert(peer.run_id.clone());
        }
        if !conflicts.is_empty() {
            let mut peers: Vec<String> = conflicts.into_iter().collect();
            peers.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            Overlap::Confirmed(peers)
        } else if possible {
            Overlap::Possible
        } else {
            Overlap::None
        }
    }
}

fn confirmed_overlap(peers: &[String]) -> Value {
    let returned: Vec<&String> = peers.iter().take(8).collect();
    json!({
        "concurrent": true,
        "peerRunIds": returned,
        "peerRunIdTotal": peers.len(),
        "peerRunIdReturned": returned.len(),
        "peerRunIdsTruncated": peers.len() > returned.len(),
        "attribution": ATTRIBUTION,
    })
}

/// `readCompleteSnapshot`: a copy of a verified, complete snapshot with unique
/// non-blank run ids, or None.
fn read_complete_snapshot(read: &SnapshotReader) -> Option<SummarySnapshot> {
    let snapshot = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| read())).ok()??;
    if !snapshot.verified || snapshot.total_runs != snapshot.summaries.len() {
        return None;
    }
    let mut ids = HashSet::new();
    for summary in &snapshot.summaries {
        if js_trim(&summary.run_id).is_empty() || !ids.insert(summary.run_id.as_str()) {
            return None;
        }
    }
    Some(snapshot)
}

fn same_summary_identity(left: &RunSummary, right: &RunSummary) -> bool {
    left.run_id == right.run_id
        && left.started_at == right.started_at
        && left.workspace_id == right.workspace_id
        && left.workspace_root_ref == right.workspace_root_ref
}

/// `extractCodevalancheDesktopWorkspaceRootFromRootRef`.
fn root_from_ref(root_ref: Option<&str>) -> Option<&str> {
    let root = js_trim(root_ref?.strip_prefix("local:")?);
    (!root.is_empty()).then_some(root)
}

/// `resolvePhysicalWorkspacePath`: a plain local root's real path (lower-cased
/// on Windows), or None.
fn physical_workspace_path(value: &str) -> Option<PathBuf> {
    if !is_plain_local_root(value) {
        return None;
    }
    let resolved = dunce::canonicalize(value).ok()?;
    if cfg!(windows) {
        Some(PathBuf::from(resolved.to_str()?.to_lowercase()))
    } else {
        Some(resolved)
    }
}

fn is_plain_local_root(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() >= 2 && matches!(bytes[0], b'/' | b'\\') && matches!(bytes[1], b'/' | b'\\') {
        return false;
    }
    if cfg!(windows) {
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\')
    } else {
        value.starts_with('/')
    }
}

fn is_safe_relative_path(value: &str) -> bool {
    if value.is_empty() || value.contains('\0') || is_absolute_path(value) {
        return false;
    }
    !value.replace('\\', "/").split('/').any(|segment| segment == "..")
}

/// `path.isAbsolute` of the platform the app runs on.
fn is_absolute_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    if cfg!(windows) {
        matches!(bytes.first(), Some(b'/' | b'\\'))
            || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\'))
    } else {
        value.starts_with('/')
    }
}

/// `Date.parse` of the ISO-8601 timestamps the journal writes, in ms.
fn read_timestamp(value: &str) -> Option<i64> {
    let parsed = time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339).ok()?;
    Some(parsed.unix_timestamp_nanos().div_euclid(1_000_000) as i64)
}

fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
fn js_trim(value: &str) -> &str {
    value.trim_matches(js_space)
}
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `normalizeCodevalancheNativePermission(value)`: the exact opaque selection
/// rebuilt in its declared key order, or None.
pub fn normalize_native_permission(value: &Value) -> Option<Value> {
    const DEFAULT: &str = "codevalanche:harness-default";
    let record = value.as_object()?;
    let contract = record.get("contractId")?.as_str()?;
    let id = record.get("value")?.as_str()?;
    // `isNativePermissionId`: JS length (UTF-16 units) and `trim`.
    let units = id.encode_utf16().count();
    if units == 0 || units > 256 || js_trim(id) != id {
        return None;
    }
    let native = record.get("native")?.as_object()?;
    let same = |field: &str| native.get(field).and_then(Value::as_str) == Some(id);
    let gemini_mode = |s: &str| {
        let b = s.as_bytes();
        !b.is_empty()
            && b.len() <= 64
            && b[0].is_ascii_alphanumeric()
            && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
    };
    let field = match contract {
        "zcode" if same("mode") && (["plan", "build", "edit", "yolo", "auto"].contains(&id) || id == DEFAULT) => "mode",
        "gemini-cli" if same("approvalMode") && (gemini_mode(id) || id == DEFAULT) => "approvalMode",
        "codex" if same("permissions") => "permissions",
        "claude-code" if same("permissionMode") => "permissionMode",
        _ => return None,
    };
    Some(json!({"contractId": contract, "value": id, "native": {field: id}}))
}

// --- the windows kept by run id, and the native sources ---

struct Windows {
    order: VecDeque<String>,
    open: HashMap<String, Arc<Mutex<Observation>>>,
}
static WINDOWS: LazyLock<Mutex<Windows>> =
    LazyLock::new(|| Mutex::new(Windows { order: VecDeque::new(), open: HashMap::new() }));
static RUNTIME: RwLock<Option<Weak<NativeRuntime>>> = RwLock::new(None);

fn window(run_id: &str) -> Option<Arc<Mutex<Observation>>> {
    WINDOWS.lock().unwrap_or_else(|p| p.into_inner()).open.get(run_id).cloned()
}

/// Opens (or reopens) the run's window; called before the CLI launches.
pub fn begin(run_id: &str, workspace_id: &str, workspace_root: &Path, options: ObservationOptions) {
    let observation = Observation::begin(run_id, workspace_id, workspace_root, options);
    let mut windows = WINDOWS.lock().unwrap_or_else(|p| p.into_inner());
    windows.order.retain(|id| id != run_id);
    windows.order.push_back(run_id.to_owned());
    windows.open.insert(run_id.to_owned(), Arc::new(Mutex::new(observation)));
    while windows.order.len() > MAX_OPEN_WINDOWS {
        if let Some(oldest) = windows.order.pop_front() {
            windows.open.remove(&oldest);
        }
    }
}

/// The run's `workspaceMutationAudit`, or None (no window, or one that cannot
/// describe this diff).
pub fn read_audit(run_id: &str, diff_artifact: &Value) -> Option<Value> {
    let observation = window(run_id)?;
    let mut observation = observation.lock().unwrap_or_else(|p| p.into_inner());
    observation.read_audit(diff_artifact)
}

/// `readUndoUnavailablePreimage` of the run's window.
pub fn undo_unavailable_marker(run_id: &str) -> Option<Value> {
    let observation = window(run_id)?;
    let observation = observation.lock().unwrap_or_else(|p| p.into_inner());
    observation.undo_unavailable_marker()
}

/// Drops the run's window once its evidence is read.
pub fn forget(run_id: &str) {
    let mut windows = WINDOWS.lock().unwrap_or_else(|p| p.into_inner());
    windows.order.retain(|id| id != run_id);
    windows.open.remove(run_id);
}

/// `supply_seams`: the composed runtime whose durable index and worker
/// liveness the native windows read.
pub fn bind_runtime(runtime: &Arc<NativeRuntime>) {
    *RUNTIME.write().unwrap_or_else(|p| p.into_inner()) = Some(Arc::downgrade(runtime));
}

fn bound_runtime() -> Option<Arc<NativeRuntime>> {
    RUNTIME.read().unwrap_or_else(|p| p.into_inner()).as_ref()?.upgrade()
}

/// The verified durable index as a summary snapshot; an index that cannot be
/// read is no snapshot.
pub fn native_snapshot(runtime: &NativeRuntime) -> Option<SummarySnapshot> {
    let rows = runtime.store.run_summary_scopes().ok()?;
    let summaries = rows.iter().map(RunSummary::from_value).collect::<Option<Vec<_>>>()?;
    Some(SummarySnapshot { verified: true, total_runs: summaries.len(), summaries })
}

/// The run's requested native permission: the `nativePermission` of its latest
/// `external_agent.run` request.
pub fn native_execution_mode(runtime: &NativeRuntime, run_id: &str) -> Option<Value> {
    let events = runtime.store.read_run(run_id).ok()?;
    events
        .iter()
        .rev()
        .find(|e| e["kind"] == "tool.requested" && e["payload"]["capabilityId"] == "external_agent.run")
        .map(|e| e["payload"]["input"]["nativePermission"].clone())
        .filter(|v| !v.is_null())
}

/// The options the incumbent's provider passes (`readNativeWorkspaceMutation
/// SummarySnapshot`, `isNativeRunWorkerActive`), over the bound runtime.
pub fn native_options(runtime: &Arc<NativeRuntime>, run_id: &str, workspace_id: &str) -> ObservationOptions {
    let snapshot_runtime = Arc::downgrade(runtime);
    let liveness_runtime = Arc::downgrade(runtime);
    ObservationOptions {
        run_id: run_id.to_owned(),
        workspace_id: workspace_id.to_owned(),
        execution_mode: native_execution_mode(runtime, run_id),
        read_summary_snapshot: Arc::new(move || native_snapshot(&*snapshot_runtime.upgrade()?)),
        is_run_worker_active: Some(Arc::new(move |id: &str| {
            liveness_runtime.upgrade().map(|runtime| runtime.run_worker_active(id))
        })),
        now: None,
    }
}

/// Opens the run's window over the bound runtime; without one there is no
/// window, as the incumbent has no observation without its summary reader.
pub fn begin_native(run_id: &str, workspace_id: &str, workspace_root: &Path) {
    if let Some(runtime) = bound_runtime() {
        begin(run_id, workspace_id, workspace_root, native_options(&runtime, run_id, workspace_id));
    }
}

/// `read_mutation_evidence`'s audit: the run's window, opened now when no
/// launch opened it.
pub fn read_audit_native(run_id: &str, workspace_id: &str, workspace_root: &Path, diff_artifact: &Value) -> Option<Value> {
    if window(run_id).is_none() {
        begin_native(run_id, workspace_id, workspace_root);
    }
    read_audit(run_id, diff_artifact)
}

#[cfg(test)]
#[path = "agents_owners_mutation_audit_tests.rs"]
mod tests;

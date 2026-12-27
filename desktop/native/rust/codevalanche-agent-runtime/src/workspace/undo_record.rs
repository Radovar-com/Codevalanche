//! A native turn's own Undo operation in the workspace operation history, and
//! the settlement readback of those records.
//!
//! Ports `recordCodevalancheDesktopNativeTurnUndoOperation`
//! (`_runtimeTranscript.ts`) over `recordWorkspaceOperationHistory`
//! (`operations/history.ts`), and the cleanup-record readback of
//! `readCanonicalCodevalancheNativeSettlementEvidence`. The history file is the
//! one `undo.rs` plans and applies from, so a card the user sees is never one
//! the Undo route knows nothing about.
use super::undo::history;
use crate::{kernel::RunStatus, AgentError, AgentResult};
use codevalanche_projects::{files, fs, registry, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

const HISTORY: &str = ".creator/operation-history.json";
/// The reason of a file the turn is known to have created: its name was compared with every name
/// from before the turn, in any case. Older versions did not compare and never wrote this.
pub(super) const CREATED: &str = "native_turn.created_file";
/// `CODEVALANCHE_WORKSPACE_OPERATION_UNDO_MAX_PATHS` (`undoLimits.ts`).
pub const UNDO_MAX_PATHS: usize = 2_000;
/// `OperationHistoryEntrySchema`'s key order: zod's parse rebuilds every entry
/// in this order, so the readback hashes the same bytes the incumbent does.
const ENTRY_KEYS: [&str; 11] = [
    "id",
    "operationRunId",
    "workspaceId",
    "operationKind",
    "path",
    "status",
    "reason",
    "inverseOperations",
    "postOperationState",
    "undoConsumedAt",
    "createdAt",
];

/// `resolveCodevalancheDesktopNativeTurnUndo`: the last resolved
/// `external_agent.run` call and its complete preimage, or None.
pub fn native_turn_undo(state: &Value) -> Option<(&Value, &Value)> {
    let tool = last_resolved_run(state)?;
    let preimage = &tool["output"]["undoPreimage"];
    let complete = preimage["unrecoverablePaths"].as_array().is_some_and(Vec::is_empty)
        && preimage["files"].as_array().is_some_and(|files| !files.is_empty());
    complete.then_some((tool, preimage))
}
fn last_resolved_run(state: &Value) -> Option<&Value> {
    state["toolCalls"]
        .as_array()?
        .iter()
        .rev()
        .find(|tool| tool["capabilityId"] == "external_agent.run" && tool["status"] == "resolved")
}

/// Records the turn's Undo group before its transcript row. Total for the
/// caller (the incumbent swallows every failure here); the result is for tests.
pub fn record_native_turn(ctx: &ProjectsContext, workspace_id: &str, state: &Value, created_at: &str) -> AgentResult<()> {
    let manifest = registry::read_manifest_raw(ctx, workspace_id)?;
    let workspace_id = manifest["id"].as_str().unwrap_or(workspace_id).to_owned();
    let output = external_output(state);
    let all_paths = run_changed_paths(state, output);
    let entries = match native_turn_undo(state) {
        Some((tool, preimage)) if all_paths.len() <= UNDO_MAX_PATHS => {
            let run = tool["toolCallId"].as_str().unwrap_or_default();
            preimage["files"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|file| {
                    let path = file["path"].as_str().unwrap_or_default();
                    json!({
                        "id": format!("{run}:{path}"),
                        "operationRunId": run,
                        "workspaceId": workspace_id,
                        "operationKind": if file["previousContent"].is_null() { "ScaffoldFile" } else { "EditText" },
                        "path": path,
                        "status": "applied",
                        "reason": if file["previousContent"].is_null() { CREATED } else { "A native harness turn wrote this file." },
                        "inverseOperations": [{"kind": "RestoreFile", "path": path, "content": file["previousContent"]}],
                        "postOperationState": [{"path": path, "contentSha256": file["contentSha256"]}],
                        "createdAt": created_at,
                    })
                })
                .collect::<Vec<_>>()
        }
        _ => {
            let Some(tool) = last_resolved_run(state) else { return Ok(()) };
            let output = &tool["output"];
            let paths = run_changed_paths(state, Some(output));
            let unrecoverable = output["undoPreimage"]["unrecoverablePaths"].as_array();
            if !(paths.len() > UNDO_MAX_PATHS || unrecoverable.is_some_and(|p| !p.is_empty())) {
                return Ok(());
            }
            let path = paths
                .first()
                .cloned()
                .or_else(|| unrecoverable.and_then(|p| p[0].as_str()).map(str::to_owned))
                .unwrap_or_default();
            let run = tool["toolCallId"].as_str().unwrap_or_default();
            vec![json!({
                "id": format!("{run}:undo-unavailable"),
                "operationRunId": run,
                "workspaceId": workspace_id,
                "operationKind": "NativeUndoUnavailable",
                "path": path,
                "status": "applied",
                "reason": "The complete prior file state was not captured for this turn.",
                "inverseOperations": [],
                "createdAt": created_at,
            })]
        }
    };
    append(ctx, &manifest, entries)
}

/// `recordWorkspaceOperationHistory`: deduplicated by (workspace, operation
/// run, id) inside the project's mutation lock, the first durable entry kept.
fn append(ctx: &ProjectsContext, manifest: &Value, entries: Vec<Value>) -> AgentResult<()> {
    if entries.is_empty() {
        return Ok(());
    }
    // Only this project's metadata is written, so another project's Git fetch
    // or draft must not hold back the end of a turn here. The same project, a
    // repository that holds this metadata, and whoever holds every project at
    // once still take turns with this write.
    let _lock = files::MutationGuard::for_record(ctx, manifest);
    let root = ctx.metadata_root(manifest)?;
    let path = fs::checked_path(&root, HISTORY, true)?;
    // A cached group is speculative until publish compares the original
    // bytes on disk. A race drops it and rebuilds from the current file.
    for _ in 0..3 {
        let hit = HISTORY_CACHE.lock().unwrap_or_else(|e| e.into_inner()).take(&path);
        let (original, mut known, saved, reusable) = match hit {
            Some(hit) => (Some(hit.bytes), hit.known, None, true),
            None => {
                let (raw, bytes, clean) = super::undo::history_for_write(ctx, manifest)?;
                let saved = raw["entries"].as_array().unwrap();
                let known = saved.iter().map(identity).collect();
                let reusable = clean && !saved.is_empty();
                (bytes, known, Some(raw), reusable)
            }
        };
        let additions: Vec<_> = entries.iter().filter(|e| known.insert(identity(e))).collect();
        let cacheable = additions.iter().all(|e| super::undo::entry_valid(e));
        let bytes = if additions.is_empty() {
            // A duplicate is only a no-op if it still exists on disk.
            let Some(old) = original else { continue };
            if !unchanged(&path, &old).unwrap_or(false) {
                continue;
            }
            if saved.is_some() {
                return Ok(());
            }
            old
        } else {
            // Reuse a fully validated v1 array even after a process restart.
            let spliced = original.as_deref().filter(|_| reusable && cacheable)
                .and_then(|old| splice(old, &additions));
            let next = match spliced {
                Some(bytes) => bytes,
                None => {
                    let Some(raw) = saved else { continue };
                    let mut all: Vec<_> = raw["entries"].as_array().unwrap().iter().collect();
                    all.extend(additions);
                    if cacheable {
                        encode(&all).map_err(std::io::Error::other)?
                    } else {
                        let mut bytes = fs::json_stringify(&json!({"version":1,"entries":all}), true).into_bytes();
                        bytes.push(b'\n');
                        bytes
                    }
                }
            };
            if !publish(&root, &path, original.as_deref(), &next)? {
                continue;
            }
            next
        };
        if cacheable {
            HISTORY_CACHE.lock().unwrap_or_else(|e| e.into_inner()).keep(path, CachedHistory { bytes, known });
        }
        return Ok(());
    }
    Err(changed_history().into())
}

// The document itself changes identity at each rename. Serialize cooperating
// processes on a stable sibling and recheck all bytes after staging, including
// on each retry of a contended Windows rename. False means rebuild from disk.
pub(super) fn publish(
    root: &std::path::Path,
    path: &std::path::Path,
    expected: Option<&[u8]>,
    bytes: &[u8],
) -> ProjectsResult<bool> {
    use codevalanche_fs_journal::{atomic::{open_lock_under, AtomicWrite, AtomicWriteOptions}, FsError, FsLimits};
    use std::io::Error;

    let options = AtomicWriteOptions { create_parents: true, ..AtomicWriteOptions::durable() };
    let limits = FsLimits { max_file_bytes: u64::MAX, ..FsLimits::DEFAULT };
    let anchor = path.ancestors().last().ok_or_else(changed_history)?;
    let mut writer = AtomicWrite::begin_under(anchor, path, &options, &limits).map_err(Error::other)?;
    writer.write_all(bytes).map_err(Error::other)?;
    writer.prepare().map_err(Error::other)?;
    let lease = open_lock_under(anchor, &path.with_extension("lock")).map_err(Error::other)?;
    let start = std::time::Instant::now();
    loop {
        match lease.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) if start.elapsed().as_secs() < 3 =>
                std::thread::sleep(std::time::Duration::from_millis(10)),
            Err(std::fs::TryLockError::WouldBlock) => return Err(changed_history()),
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
        }
    }
    let mut changed = false;
    let result = writer.commit_in_scope(|| {
        if !fs::checked_path(root, HISTORY, true).is_ok_and(|p| p == path) {
            return Err(FsError::transaction_state("operation_history_changed"));
        }
        let current = match std::fs::symlink_metadata(path) {
            Ok(meta) if !meta.is_file() || meta.permissions().readonly() =>
                return Err(FsError::transaction_state("operation_history_changed")),
            Ok(_) => expected.is_some_and(|old| unchanged(path, old).unwrap_or(false)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => expected.is_none(),
            Err(e) => return Err(FsError::from_io(&e, Some(path), "operation_history_changed")),
        };
        if !current {
            changed = true;
            return Err(FsError::transaction_state("operation_history_changed"));
        }
        Ok(())
    });
    match result {
        Ok(()) => Ok(true),
        Err(_) if changed => Ok(false),
        Err((error, _)) => Err(Error::other(error).into()),
    }
}

pub(super) fn changed_history() -> ProjectsError {
    ProjectsError::new(409, "operation_history_changed",
        "Undo refused because this operation's history changed after it was reviewed. Review the changed files again.")
}

fn identity(e: &Value) -> String {
    serde_json::to_string(&[&e["workspaceId"], &e["operationRunId"], &e["id"]]).expect("JSON history identity")
}

/// `fs::write_json` of `{"version":1,"entries":[...]}` with at least one
/// entry is exactly HEAD, the entries joined by ",\n", then TAIL.
const HEAD: &str = "{\n  \"version\": 1,\n  \"entries\": [\n";
const TAIL: &str = "\n  ]\n}\n";

/// Valid entries only have named keys and string/null leaves, so pretty
/// serde output matches fs::write_json without its general JS number/key
/// conversions or an owned copy of the entries.
pub(super) fn encode<T: serde::Serialize>(entries: &[T]) -> serde_json::Result<Vec<u8>> {
    #[derive(serde::Serialize)]
    struct History<'a, T> {
        version: u8,
        entries: &'a [T],
    }
    let mut bytes = serde_json::to_vec_pretty(&History { version: 1, entries })?;
    bytes.push(b'\n');
    Ok(bytes)
}

/// The bytes `fs::write_json` would write for `cached` plus `additions`, or
/// None when an addition is one the history reader would drop.
fn splice(old: &[u8], additions: &[&Value]) -> Option<Vec<u8>> {
    if !old.starts_with(HEAD.as_bytes()) || !additions.iter().all(|e| super::undo::entry_valid(e)) {
        return None;
    }
    let body = old.strip_suffix(TAIL.as_bytes())?;
    let group = encode(additions).ok()?;
    let piece = group.strip_prefix(HEAD.as_bytes())?.strip_suffix(TAIL.as_bytes())?;
    let mut out = Vec::with_capacity(old.len() + 2 + piece.len());
    out.extend_from_slice(body);
    out.extend_from_slice(b",\n");
    out.extend_from_slice(piece);
    out.extend_from_slice(TAIL.as_bytes());
    Some(out)
}

/// Editors can preserve both the file size and modification time. Check
/// the actual bytes before reusing a history, with bounded scratch space.
fn unchanged(path: &std::path::Path, expected: &[u8]) -> std::io::Result<bool> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut buffer = [0; 64 * 1024];
    for chunk in expected.chunks(buffer.len()) {
        file.read_exact(&mut buffer[..chunk.len()])?;
        if &buffer[..chunk.len()] != chunk {
            return Ok(false);
        }
    }
    Ok(file.read(&mut buffer[..1])? == 0)
}
struct CachedHistory {
    bytes: Vec<u8>,
    known: BTreeSet<String>,
}
/// The last histories this process wrote, newest last. Bounded in count and
/// bytes: a history past the byte cap takes the full path every time.
struct HistoryCache(Vec<(std::path::PathBuf, CachedHistory)>);
const CACHE_WORKSPACES: usize = 4;
const CACHE_BYTES: usize = 64 * 1024 * 1024;
impl HistoryCache {
    /// Speculative until the final byte check in publish or the duplicate path.
    fn take(&mut self, path: &std::path::Path) -> Option<CachedHistory> {
        let at = self.0.iter().position(|(p, _)| p == path)?;
        let (_, hit) = self.0.remove(at);
        Some(hit)
    }
    fn keep(&mut self, path: std::path::PathBuf, entry: CachedHistory) {
        self.0.retain(|(p, _)| p != &path);
        if entry.bytes.len() > CACHE_BYTES {
            return;
        }
        self.0.push((path, entry));
        while self.0.len() > CACHE_WORKSPACES
            || self.0.iter().map(|(_, e)| e.bytes.len()).sum::<usize>() > CACHE_BYTES
        {
            self.0.remove(0);
        }
    }
}
static HISTORY_CACHE: std::sync::Mutex<HistoryCache> = std::sync::Mutex::new(HistoryCache(Vec::new()));

/// Another writer of the history (Undo marking a group consumed) drops this
/// process's copy immediately.
pub(crate) fn forget_written_history(path: &std::path::Path) {
    let mut cache = HISTORY_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.0.retain(|(p, _)| p != path);
}

/// The settlement's cleanup records, `JSON.stringify`-ed as the incumbent
/// hashes them: `[]` for a run without a typed Undo, else every history entry
/// of this workspace and turn, refused when one preimage file has none.
pub fn cleanup_records(ctx: &ProjectsContext, workspace_id: &str, state: &Value) -> AgentResult<String> {
    let Some((tool, preimage)) = native_turn_undo(state) else { return Ok("[]".into()) };
    let run = tool["toolCallId"].as_str().unwrap_or_default();
    let manifest = registry::read_manifest_raw(ctx, workspace_id)?;
    let raw = history(ctx, &manifest)?;
    let records: Vec<Value> = raw["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["workspaceId"] == workspace_id && e["operationRunId"] == run)
        .map(schema_order)
        .collect();
    let ids: BTreeSet<_> = records.iter().filter_map(|e| e["id"].as_str()).collect();
    let covered = preimage["files"].as_array().into_iter().flatten().all(|file| {
        let id = format!("{run}:{}", file["path"].as_str().unwrap_or_default());
        ids.contains(id.as_str())
    });
    covered
        .then(|| fs::json_stringify(&Value::Array(records), false))
        .ok_or_else(cleanup_incomplete)
}
/// The settlement's own refusal code; never shown to the user as text.
fn cleanup_incomplete() -> AgentError {
    AgentError::new(409, "native_settlement_cleanup_incomplete", "native_settlement_cleanup_incomplete")
}
fn schema_order(entry: &Value) -> Value {
    let mut out = Map::new();
    for key in ENTRY_KEYS {
        if let Some(value) = entry.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    Value::Object(out)
}

/// `extractCodevalancheDesktopExternalAgentOutput`: a stopped run's failed
/// call still carries its partial output.
fn external_output(state: &Value) -> Option<&Value> {
    let tools = state["toolCalls"].as_array()?;
    for tool in tools.iter().rev() {
        if tool["capabilityId"] != "external_agent.run" {
            continue;
        }
        let stopped = tool["status"] == "failed" && RunStatus::read(state) == Some(RunStatus::Cancelled);
        if tool["status"] != "resolved" && !stopped {
            continue;
        }
        return tool["output"].is_object().then_some(&tool["output"]);
    }
    None
}

/// `extractCodevalancheDesktopRunChangedPaths`: the latest diff decisions'
/// paths when any are readable, else the diff's own file paths and its
/// omitted created paths, each kept once and only when agent-readable.
pub fn run_changed_paths(state: &Value, output: Option<&Value>) -> Vec<String> {
    let decisions: Vec<String> = state["externalDiffDecisions"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .flat_map(|d| d["changedPaths"].as_array().into_iter().flatten())
        .filter_map(|p| p.as_str().map(str::to_owned))
        .collect();
    let visible = readable_once(decisions);
    if !visible.is_empty() {
        return visible;
    }
    let Some(output) = output else { return Vec::new() };
    let mut paths = diff_paths(output["diffArtifact"]["content"].as_str().unwrap_or_default());
    paths.extend(
        output["diffArtifact"]["omittedCreatedPaths"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str().map(str::to_owned)),
    );
    readable_once(paths)
}
fn readable_once(paths: Vec<String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    paths
        .into_iter()
        .filter(|p| codevalanche_projects::search::readable(p) && seen.insert(p.clone()))
        .collect()
}
/// One path per `diff --git` section, as the file-change cards name it: the
/// new side, or the old side of a deletion.
fn diff_paths(diff: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut old: Option<String> = None;
    for line in diff.lines() {
        if line.starts_with("diff --git ") {
            old = None;
        } else if let Some(rest) = line.strip_prefix("--- ") {
            old = side(rest, "a/");
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            if let Some(path) = side(rest, "b/").or_else(|| old.take()) {
                out.push(path);
            }
        } else if let Some(rest) = line.strip_prefix("rename to ") {
            out.push(unquote(rest));
        }
    }
    out
}
fn side(raw: &str, prefix: &str) -> Option<String> {
    let path = unquote(raw.trim_end_matches('\t'));
    path.strip_prefix(prefix).map(str::to_owned)
}
/// Git's C-style path quoting undone (`core.quotePath`).
fn unquote(raw: &str) -> String {
    let Some(inner) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else { return raw.to_owned() };
    let bytes = inner.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            if next.is_ascii_digit() && i + 4 <= bytes.len() {
                let oct = std::str::from_utf8(&bytes[i + 1..i + 4]).ok().and_then(|s| u8::from_str_radix(s, 8).ok());
                if let Some(b) = oct {
                    out.push(b);
                    i += 4;
                    continue;
                }
            }
            out.push(match next {
                b't' => b'\t',
                b'n' => b'\n',
                other => other,
            });
            i += 2;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
#[path = "undo_record_tests.rs"]
mod tests;

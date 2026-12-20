//! Delete chat is permanent (Maintainer, 24 Nov 2026): the runs of a deleted
//! conversation lose their text in the journal too, not only in the chat.
//!
//! `events.forgotten-runs.json` names those runs, signed with the journal's
//! own key. Every compaction pass rewrites the lines of a named run that has
//! ended and no lease holds: each text becomes "" (`forget_plan`), nothing of it
//! goes to an archive, and a line an earlier pass already rewrote is
//! rewritten again. The usual verification of the new journal (same runs,
//! same event counts, no id counter lower) runs before the swap, so a wrong
//! rewrite is refused instead of kept.
//!
//! `pending` stays true while a named run still holds text somewhere; it
//! makes the hourly pass run even below the size threshold.
use super::{write_durably, CResult};
use codevalanche_agent_durable_writer::RecordVerifier;
use serde_json::{json, Map, Value};
use std::{collections::BTreeSet, path::Path};

pub(crate) const FILE: &str = "events.forgotten-runs.json";
const DOMAIN: &str = "codevalanche.forgotten-runs@1";
const MAX_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Forgotten {
    pub runs: BTreeSet<String>,
    /// Named runs whose live lines lost their text.
    pub live_done: BTreeSet<String>,
    /// Named runs no archive holds a line of any more.
    pub archive_done: BTreeSet<String>,
}

impl Forgotten {
    pub(crate) fn pending(&self) -> bool {
        self.runs.iter().any(|run| !self.live_done.contains(run) || !self.archive_done.contains(run))
    }
    pub(crate) fn live_pending(&self) -> impl Iterator<Item = &String> {
        self.runs.iter().filter(|run| !self.live_done.contains(*run))
    }
}

/// The signed list; an unreadable or unsigned file names no run (it never
/// blocks a pass), and the next `add` starts it again.
pub(crate) fn read(root: &Path, verifier: &RecordVerifier) -> Forgotten {
    let path = root.join(FILE);
    // Read outside the pass's metered I/O: a few hundred bytes, never paced.
    let Ok(meta) = std::fs::metadata(&path) else { return Forgotten::default() };
    if meta.len() > MAX_BYTES {
        return Forgotten::default();
    }
    let Some(mut doc) = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
        return Forgotten::default();
    };
    let Some(mac) = doc.as_object_mut().and_then(|o| o.shift_remove("mac")) else { return Forgotten::default() };
    if doc["schema"] != DOMAIN
        || doc["logId"] != verifier.manifest()["audit"]["logId"]
        || !verifier.verify(DOMAIN, &doc, mac.as_str().unwrap_or(""))
    {
        return Forgotten::default();
    }
    let set = |field: &str| -> BTreeSet<String> {
        doc[field].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default()
    };
    Forgotten { runs: set("runs"), live_done: set("liveDone"), archive_done: set("archiveDone") }
}

pub(crate) fn write(root: &Path, verifier: &RecordVerifier, state: &Forgotten) -> CResult<()> {
    let mut doc = json!({
        "schema": DOMAIN,
        "logId": verifier.manifest()["audit"]["logId"],
        "runs": state.runs.iter().collect::<Vec<_>>(),
        "liveDone": state.live_done.iter().collect::<Vec<_>>(),
        "archiveDone": state.archive_done.iter().collect::<Vec<_>>(),
        "pending": state.pending(),
    });
    let mac = verifier.sign(DOMAIN, &doc);
    doc["mac"] = json!(mac);
    write_durably(root, &root.join(FILE), format!("{doc}\n").as_bytes())
}

/// Whether a pass must run whatever the journal's size. Read without the key:
/// it only starts a pass, which then reads the signed list itself.
pub(crate) fn pending_hint(root: &Path) -> bool {
    std::fs::read(root.join(FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .is_some_and(|doc| doc["pending"] == true)
}

/// The brake (24 Nov 2026): a forgetting pass the journal refused three times
/// at the same head stops being forced until the journal changes, so a deleted
/// chat never costs a full read of a large journal every hour for nothing.
const STALL: &str = "events.forget-stall.json";
const STALL_LIMIT: u64 = 3;

fn head_id(root: &Path) -> String {
    std::fs::read(root.join("events.head.json")).map(|b| super::sha256_hex(&b)).unwrap_or_default()
}

/// Whether a pass must run for the deleted chats now, whatever the size and
/// the earlier passes' spent allowance: pending, and not braked at this head.
pub(crate) fn force_hint(root: &Path) -> bool {
    if !pending_hint(root) {
        return false;
    }
    let stall = std::fs::read(root.join(STALL)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    !stall.is_some_and(|s| s["head"] == head_id(root).as_str() && s["refused"].as_u64().unwrap_or(0) >= STALL_LIMIT)
}

/// Counts a forced pass the journal refused at this head; a committed pass, or
/// nothing pending, starts the count again.
pub(crate) fn note_pass(root: &Path, result: &super::CompactionResult) {
    let refused = pending_hint(root)
        && matches!(result.outcome, "deferred" | "refused")
        && matches!(result.reason.as_str(), "read_budget_infeasible" | "write_budget_infeasible" | "insufficient_space");
    if !refused {
        // A skipped pass (below the size threshold, already running) tells nothing.
        if !pending_hint(root) || result.outcome == "committed" {
            let _ = std::fs::remove_file(root.join(STALL));
        }
        return;
    }
    let head = head_id(root);
    let before = std::fs::read(root.join(STALL)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .filter(|s| s["head"] == head.as_str()).and_then(|s| s["refused"].as_u64()).unwrap_or(0);
    let _ = write_durably(root, &root.join(STALL), json!({"head": head, "refused": before + 1}).to_string().as_bytes());
}

/// Adds runs (the list is then pending); answers how many were new.
pub(crate) fn add(root: &Path, verifier: &RecordVerifier, runs: impl IntoIterator<Item = String>) -> CResult<usize> {
    let mut state = read(root, verifier);
    let before = state.runs.len();
    state.runs.extend(runs);
    let added = state.runs.len() - before;
    if added > 0 || !root.join(FILE).exists() {
        write(root, verifier, &state)?;
    }
    if added > 0 {
        // A new deletion is asked for: the brake starts again.
        let _ = std::fs::remove_file(root.join(STALL));
    }
    Ok(added)
}

/// Marks done in the archives every named run no archive member lists any
/// more. Runs after a pass, outside its metered I/O.
pub(crate) fn settle_archives(root: &Path, verifier: &RecordVerifier) -> CResult<()> {
    let state = read(root, verifier);
    let waiting: Vec<&String> = state.runs.iter().filter(|run| !state.archive_done.contains(*run)).collect();
    if waiting.is_empty() {
        return Ok(());
    }
    let mut listed = BTreeSet::new();
    if let Some(raw) = super::ledger::read_raw(root)? {
        let ledger = super::ledger::parse(&raw, verifier)?;
        for pass in ledger.passes() {
            let (_, index, _) = super::expiry_policy::source_index(root, &pass)?;
            for member in index["members"].as_array().into_iter().flatten() {
                listed.extend(member["runIds"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned));
            }
        }
    }
    let done: Vec<String> = waiting.into_iter().filter(|run| !listed.contains(*run)).cloned().collect();
    if done.is_empty() {
        return Ok(());
    }
    let mut next = state;
    next.archive_done.extend(done);
    write(root, verifier, &next)
}

/// After any pass (the hourly one and one asked for): while the list is
/// pending, the steer receipts of runs done in the live journal go, and runs
/// no archive lists any more are done there. Outside the pass's metered I/O.
pub(crate) fn after_pass(store: &crate::store::RuntimeStore) -> CResult<()> {
    let root = store.journal_root();
    if !pending_hint(root) {
        return Ok(());
    }
    let signer = store.compaction_exclusive(|j| j.record_verifier())?;
    drop_steer_receipts(root, &read(root, &signer).live_done);
    settle_archives(root, &signer)
}

/// Removes the steer receipts (the words the user typed to steer a run) of
/// `runs`: every `steer-receipts-v1/<run key>` folder whose receipts name one
/// of them. A named run has ended, so no receipt is being written there.
/// Answers how many folders went.
pub(crate) fn drop_steer_receipts(root: &Path, runs: &BTreeSet<String>) -> usize {
    let store = root.join("steer-receipts-v1");
    let Ok(folders) = std::fs::read_dir(&store) else { return 0 };
    let mut removed = 0;
    for folder in folders.filter_map(Result::ok) {
        let path = folder.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(&path) else { continue };
        let named = files.filter_map(Result::ok).map(|f| f.path()).filter(|f| f.extension().is_some_and(|e| e == "json")).any(|f| {
            std::fs::read(&f)
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|doc| doc["receipt"]["scope"]["runId"].as_str().map(|run| runs.contains(run)))
                .unwrap_or(false)
        });
        if named && std::fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Keys whose string value says what an event is, not what anyone wrote:
/// identifiers, kinds, states and times. Everything else is text.
fn structural(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower == "id"
        || key.ends_with("Id")
        || key.ends_with("ID")
        || key.ends_with("Ids")
        || key.ends_with("At")
        || matches!(
            lower.as_str(),
            "kind" | "type" | "subtype" | "status" | "state" | "outcome" | "phase" | "ts" | "v" | "payloadv"
                | "engine" | "origin" | "permissionmode" | "decision" | "format" | "schema" | "algorithm"
                | "generation" | "role" | "channel" | "code"
        )
}

fn redact_value(key: Option<&str>, value: &Value) -> Value {
    match value {
        Value::String(_) => {
            if key.is_some_and(structural) || super::line::counted_id(value) {
                value.clone()
            } else {
                Value::String(String::new())
            }
        }
        Value::Array(items) => Value::Array(items.iter().map(|v| redact_value(key, v)).collect()),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), redact_value(Some(k), v));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// The event with every text of its payload emptied, preserving strings
/// counted by the ID allocator.
pub(super) fn forget_plan(event: &Value) -> Value {
    let mut next = event.clone();
    if let Some(payload) = event.get("payload") {
        next["payload"] = redact_value(None, payload);
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_empties_text_and_keeps_ids_kinds_and_counted_strings() {
        let event = json!({"v":1,"runId":"run_1","seq":2,"kind":"tool.resolved","ts":"2026-11-24T00:00:00.000Z",
            "payload":{"toolCallId":"run_1_tool","capabilityId":"external_agent.run","status":"ok",
                "output":{"assistantMessage":"SECRET answer","files":[{"previousContent":"SECRET file"}]},
                "messages":[{"role":"user","content":"SECRET prompt"}],"ref":"tool_7","exitCode":0}});
        let next = forget_plan(&event);
        let text = next.to_string();
        assert!(!text.contains("SECRET"), "{text}");
        assert_eq!(next["payload"]["toolCallId"], "run_1_tool");
        assert_eq!(next["payload"]["status"], "ok");
        assert_eq!(next["payload"]["messages"][0]["role"], "user");
        assert_eq!(next["payload"]["ref"], "tool_7", "a counted id stays");
        assert_eq!(next["payload"]["exitCode"], 0);
        assert_eq!((next["runId"].clone(), next["kind"].clone(), next["seq"].clone()), (json!("run_1"), json!("tool.resolved"), json!(2)));
        assert_eq!(forget_plan(&next), next, "redaction is idempotent");
    }
}

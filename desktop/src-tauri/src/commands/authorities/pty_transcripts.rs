//! Durable PTY scrollback, in Rust, with the same on-disk shape.
//!
//! Ports the retired Node transcript store: a metadata
//! JSON per session plus two rotating segments. Pure persistence, so it moves
//! rather than being called through a host — and, like `AppIconStore`, it is
//! proven byte-compatible against fixtures the production Node writer produced
//! (`fixtures/pty-transcript/**`), because an installed profile written by
//! Electron and one written by the Tauri shell must be the same files.
//!
//! Two asymmetries carried over deliberately:
//!
//!   * a failed write never propagates: losing the durable copy of a terminal
//!     must not take the live terminal down with it. It costs only THAT
//!     session's frames (Astra 3 Dec 2026, Z1 P2: one failure used to disable
//!     the shared store, so every other terminal stopped recording until
//!     restart). The session retries on its next frame and its metadata names
//!     the lost range in `lostRanges`. Redaction is the opposite and fails closed — redaction
//!     failing means a secret would leak; this failing means a convenience is
//!     unavailable.
//!   * everything served here has already passed frame redaction, and the
//!     metadata says so (`redacted: true`), so a reader never has to assume.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use codevalanche_fs_atomic::atomic::{move_entry, open_append, write_atomic, AtomicWriteOptions};
use codevalanche_fs_atomic::FsLimits;

use serde_json::{json, Value};

/// Half the per-session budget; two of these is the whole allowance.
pub const MAX_SEGMENT_BYTES: u64 = 512 * 1024;
/// How many sessions keep a transcript before the oldest is evicted.
pub const MAX_SESSIONS: usize = 25;
const TRANSCRIPT_VERSION: u64 = 1;

/// The session id reaches this module already validated, but a path is built
/// from it here: re-checking is cheaper than trusting a caller not to change
/// upstream one day.
fn safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= 64
        && session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Same tmp-then-rename the store always did, without a flush: metadata is
/// rewritten after every frame, and a power cut may lose it but never tear it.
fn replace_quickly(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic(target, bytes, &AtomicWriteOptions::fast(), &FsLimits::default())
        .map(|_| ())
        .map_err(std::io::Error::other)
}

struct SessionPaths {
    current: PathBuf,
    previous: PathBuf,
    meta: PathBuf,
}

#[derive(Debug, Clone)]
struct Counters {
    pending_close_meta: bool,
    current_bytes: u64,
    meta: Value,
    /// Produced offset of the first frame that could not be written, until a
    /// later frame is written again and the range lands in `lostRanges`.
    lost_from: Option<u64>,
}

pub struct TranscriptStore {
    root: Option<PathBuf>,
    max_segment_bytes: u64,
    max_sessions: usize,
    sessions: BTreeMap<String, Counters>,
    disabled: bool,
}

impl TranscriptStore {
    pub fn new(root: Option<PathBuf>) -> Self {
        let disabled = root.is_none();
        Self {
            root,
            max_segment_bytes: MAX_SEGMENT_BYTES,
            max_sessions: MAX_SESSIONS,
            sessions: BTreeMap::new(),
            disabled,
        }
    }

    #[cfg(test)]
    fn with_bounds(root: PathBuf, max_segment_bytes: u64, max_sessions: usize) -> Self {
        Self {
            root: Some(root),
            max_segment_bytes,
            max_sessions,
            sessions: BTreeMap::new(),
            disabled: false,
        }
    }

    fn paths(&self, session_id: &str) -> Option<SessionPaths> {
        let root = self.root.as_ref()?;
        let base = root.join(session_id);
        Some(SessionPaths {
            current: base.with_extension("transcript"),
            previous: base.with_extension("transcript.1"),
            meta: base.with_extension("json"),
        })
    }

    /// tmp-then-rename: a reader either sees the previous metadata or the new
    /// one, never a truncated file whose parse failure would read as "no
    /// transcript" and silently hide a session's output.
    fn write_meta(&self, paths: &SessionPaths, meta: &Value) -> std::io::Result<()> {
        let body = serde_json::to_string_pretty(meta)
            .map_err(|error| std::io::Error::other(error.to_string()))?;
        replace_quickly(&paths.meta, body.as_bytes())
    }

    fn read_meta(&self, session_id: &str) -> Option<Value> {
        let paths = self.paths(session_id)?;
        let raw = fs::read_to_string(&paths.meta).ok()?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        (parsed.get("version") == Some(&json!(TRANSCRIPT_VERSION))).then_some(parsed)
    }

    /// Evicts the oldest transcripts until at most `max_sessions` remain.
    fn enforce_session_budget(&mut self, keep: &str) {
        let Some(root) = self.root.clone() else {
            return;
        };
        let Ok(entries) = fs::read_dir(&root) else {
            return;
        };
        let mut candidates: Vec<(String, String)> = Vec::new();
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(session_id) = name.strip_suffix(".json") else {
                continue;
            };
            if session_id == keep || !safe_session_id(session_id) {
                continue;
            }
            let started_at = self
                .read_meta(session_id)
                .and_then(|meta| {
                    meta.get("startedAt")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .unwrap_or_default();
            candidates.push((session_id.to_owned(), started_at));
        }
        // +1 for the session being kept, which is not in this list.
        let overflow = (candidates.len() + 1).saturating_sub(self.max_sessions);
        if overflow == 0 {
            return;
        }
        candidates.sort_by(|left, right| left.1.cmp(&right.1));
        for (session_id, _) in candidates.into_iter().take(overflow) {
            if let Some(paths) = self.paths(&session_id) {
                for target in [&paths.current, &paths.previous, &paths.meta] {
                    // An undeletable transcript must not stop the live session
                    // from writing.
                    let _ = fs::remove_file(target);
                }
            }
            self.sessions.remove(&session_id);
        }
    }

    /// Registers a session, before any output exists, so a session that produces
    /// nothing still leaves a record that it ran.
    pub fn open(&mut self, session_id: &str, meta_fields: TranscriptOpen<'_>) -> bool {
        if self.disabled || !safe_session_id(session_id) {
            return false;
        }
        let Some(root) = self.root.clone() else {
            return false;
        };
        if fs::create_dir_all(&root).is_err() {
            return false;
        }
        self.enforce_session_budget(session_id);
        let Some(paths) = self.paths(session_id) else {
            return false;
        };
        // A reused id must not append to a stranger's transcript.
        if replace_quickly(&paths.current, b"").is_err() {
            return false;
        }
        let _ = fs::remove_file(&paths.previous);

        let meta = json!({
            "version": TRANSCRIPT_VERSION,
            "sessionId": session_id,
            "startedAt": meta_fields.started_at,
            "endedAt": Value::Null,
            "exitCode": Value::Null,
            "shell": meta_fields.shell,
            "cwd": meta_fields.cwd,
            "workspaceRoot": meta_fields.workspace_root,
            // The project it was opened in (ui-1141); a record written before
            // shells carried one has no key and reads back as null.
            "workspaceId": meta_fields.workspace_id,
            "owner": meta_fields.owner,
            "retainedFromOffset": 0,
            "currentStartOffset": 0,
            "previousStartOffset": Value::Null,
            "producedBytes": 0,
            "redacted": true,
        });
        if self.write_meta(&paths, &meta).is_err() {
            return false;
        }
        self.sessions.insert(
            session_id.to_owned(),
            Counters {
                pending_close_meta: false,
                current_bytes: 0,
                meta,
                lost_from: None,
            },
        );
        true
    }

    /// Appends one already-redacted frame. Never propagates a failure.
    pub fn append(&mut self, session_id: &str, text: &str, produced_bytes: u64) {
        if self.disabled || text.is_empty() {
            return;
        }
        let Some(paths) = self.paths(session_id) else {
            return;
        };
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return;
        };
        let bytes = text.len() as u64;
        let frame_start = produced_bytes.saturating_sub(bytes);
        // The pump's absolute offsets preserve every gap, even when several drops
        // and accepted frames have accumulated before the writer runs.
        let written = entry.meta["producedBytes"].as_u64().unwrap_or(0);
        if frame_start > written {
            entry.lost_from.get_or_insert(written);
        }
        if let Some(lost_from) = entry.lost_from {
            // Recovering after lost frames: start a fresh segment at this
            // frame, so what is kept stays contiguous and the replay reports
            // the bytes before it as missing instead of joining both sides.
            if replace_quickly(&paths.current, b"").is_err() {
                return;
            }
            let _ = fs::remove_file(&paths.previous);
            entry.meta["retainedFromOffset"] = json!(frame_start);
            entry.meta["currentStartOffset"] = json!(frame_start);
            entry.meta["previousStartOffset"] = Value::Null;
            entry.current_bytes = 0;
            entry.lost_from = None;
            let range = json!({ "fromOffset": lost_from, "toOffset": frame_start });
            match entry
                .meta
                .get_mut("lostRanges")
                .and_then(Value::as_array_mut)
            {
                Some(ranges) => ranges.push(range),
                None => entry.meta["lostRanges"] = json!([range]),
            }
        }
        let appended = open_append(&paths.current)
            .and_then(|mut file| std::io::Write::write_all(&mut file, text.as_bytes()));
        if appended.is_err() {
            // Only this session loses this frame; the next one retries.
            entry.lost_from.get_or_insert(frame_start);
            return;
        }
        entry.current_bytes += bytes;
        entry.meta["producedBytes"] = json!(produced_bytes);

        if entry.current_bytes >= self.max_segment_bytes {
            // Rotate: current becomes previous, and whatever previous held is
            // gone. This is where the per-session bound is actually enforced.
            // A failed rename keeps everything in `current`: the next frame
            // tries again. After a rename, a missing `current` is recreated by
            // the next append.
            if move_entry(&paths.current, &paths.previous).is_ok() {
                let current_start = entry.meta["currentStartOffset"].clone();
                entry.meta["retainedFromOffset"] = current_start.clone();
                entry.meta["previousStartOffset"] = current_start;
                entry.meta["currentStartOffset"] = json!(produced_bytes);
                entry.current_bytes = 0;
            }
        }
        let meta = entry.meta.clone();
        // A refused metadata write is rewritten whole by the next frame.
        let _ = self.write_meta(&paths, &meta);
    }

    /// Records the outcome so a restored transcript can say how the session
    /// ended: how many bytes it produced (a tail lost before the disk is still
    /// counted after a restart) and whether the person closed it.
    pub fn close(
        &mut self,
        session_id: &str,
        ended_at: &str,
        exit_code: Option<i64>,
        produced_bytes: u64,
        closed_by_user: bool,
    ) {
        if self.disabled {
            return;
        }
        let Some(paths) = self.paths(session_id) else {
            return;
        };
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return;
        };
        // Astra's audit (4 Dec): frames lost just before the end are never
        // followed by a written one, so their range is closed here, open-ended.
        let written = entry.meta["producedBytes"].as_u64().unwrap_or(0);
        if let Some(lost_from) = entry.lost_from.take().or_else(|| (produced_bytes > written).then_some(written)) {
            let range = json!({ "fromOffset": lost_from, "toOffset": null });
            match entry.meta.get_mut("lostRanges").and_then(Value::as_array_mut) {
                Some(ranges) => ranges.push(range),
                None => entry.meta["lostRanges"] = json!([range]),
            }
        }
        entry.meta["endedAt"] = json!(ended_at);
        entry.meta["exitCode"] = match exit_code {
            Some(code) => json!(code),
            None => Value::Null,
        };
        entry.meta["endedProducedBytes"] = json!(produced_bytes);
        entry.meta["closedByUser"] = json!(closed_by_user);
        let meta = entry.meta.clone();
        let pending = self.write_meta(&paths, &meta).is_err();
        if let Some(entry) = self.sessions.get_mut(session_id) { entry.pending_close_meta = pending; }
    }

    pub fn retry_closed_metadata(&mut self) -> std::io::Result<()> {
        let pending: Vec<_> = self.sessions.iter().filter(|(_, e)| e.pending_close_meta)
            .map(|(session, _)| session.clone()).collect();
        for session in pending {
            let paths = self.paths(&session).ok_or_else(|| std::io::Error::other("missing transcript directory"))?;
            self.write_meta(&paths, &self.sessions[&session].meta)?;
            if let Some(entry) = self.sessions.get_mut(&session) { entry.pending_close_meta = false; }
        }
        Ok(())
    }

    /// #172 (13 Oct 2026): a session whose metadata still says `endedAt: null`
    /// when this store starts ran in a PREVIOUS instance of the app, and its PTY
    /// ended with that process: this instance has opened nothing yet, and only
    /// the instance holding the single-instance lock builds the store
    /// (`register_all`). It is recorded as ended at the last moment it was known
    /// alive -- every append rewrites the metadata, so the file's modification
    /// time -- and `exitCode` stays null: nobody saw how it ended. Best effort:
    /// a session that cannot be rewritten is left as it was.
    pub fn end_sessions_of_previous_instance(&mut self) -> Vec<String> {
        if self.disabled {
            return Vec::new();
        }
        let Some(root) = self.root.clone() else {
            return Vec::new();
        };
        let Ok(entries) = fs::read_dir(&root) else {
            return Vec::new();
        };
        let mut ended = Vec::new();
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(session_id) = name.strip_suffix(".json") else {
                continue;
            };
            if !safe_session_id(session_id) || self.sessions.contains_key(session_id) {
                continue;
            }
            let Some(mut meta) = self.read_meta(session_id) else {
                continue;
            };
            if !meta.get("endedAt").is_some_and(Value::is_null) {
                continue;
            }
            let last_alive = entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .map(time::OffsetDateTime::from)
                .unwrap_or_else(|_| time::OffsetDateTime::now_utc());
            meta["endedAt"] = json!(iso_utc(last_alive));
            // Nobody closed it: it stays listed after later restarts too.
            meta["closedByUser"] = json!(false);
            let Some(paths) = self.paths(session_id) else {
                continue;
            };
            if self.write_meta(&paths, &meta).is_ok() {
                ended.push(session_id.to_owned());
            }
        }
        ended
    }

    /// Astra's re-check (4 Dec): sessions of a previous instance that ended on
    /// their own, so the Terminal can still replay them after a restart. One
    /// the person closed, or recorded before closes said who closed them,
    /// stays closed.
    pub fn sessions_ended_on_their_own(&self) -> Vec<String> {
        if self.disabled {
            return Vec::new();
        }
        let Some(root) = self.root.clone() else {
            return Vec::new();
        };
        let Ok(entries) = fs::read_dir(&root) else {
            return Vec::new();
        };
        entries
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                let session_id = name.strip_suffix(".json")?.to_owned();
                if !safe_session_id(&session_id) || self.sessions.contains_key(&session_id) {
                    return None;
                }
                let meta = self.read_meta(&session_id)?;
                (meta.get("endedAt").is_some_and(Value::is_string)
                    && meta.get("closedByUser") == Some(&json!(false)))
                .then_some(session_id)
            })
            .collect()
    }

    /// f39: the ended-session record for a shell the previous
    /// instance left open, so the Terminal shows it again after a restart with
    /// the output it had. Built from the transcript's own metadata only, in the
    /// shape `pty.list` gives every ended session; the pid it had is not known
    /// and is not invented (0), and nobody saw how it ended (`exitCode` null).
    pub fn restart_ended_record(&self, session_id: &str) -> Option<Value> {
        if !safe_session_id(session_id) {
            return None;
        }
        let meta = self.read_meta(session_id)?;
        let written_bytes = meta.get("producedBytes").and_then(Value::as_u64)?;
        // What the session produced, including a tail that never reached the disk.
        let produced_bytes = meta
            .get("endedProducedBytes")
            .and_then(Value::as_u64)
            .map_or(written_bytes, |ended| ended.max(written_bytes));
        if meta.get("redacted") != Some(&json!(true)) {
            return None;
        }
        let saved = |key: &str| meta.get(key).cloned().unwrap_or(Value::Null);
        Some(json!({
            "sessionId": session_id,
            "state": "ended",
            "owner": saved("owner"),
            "shell": saved("shell"),
            "cwd": saved("cwd"),
            "workspaceRoot": saved("workspaceRoot"),
            "workspaceId": saved("workspaceId"),
            "pid": 0,
            "startedAt": saved("startedAt"),
            "endedAt": saved("endedAt"),
            "exitCode": saved("exitCode"),
            "signal": Value::Null,
            "closedByUser": false,
            "producedBytes": produced_bytes,
            "totalDrops": { "droppedBytes": 0, "droppedChunks": 0 },
            "redactedSpans": 0,
            "nativeOperationResults": [],
        }))
        .filter(crate::commands::pty::ended_row_readable)
    }

    /// Reads a transcript back — the restart path: replaying an ended session
    /// when the Studio adopts it again.
    pub fn read(&self, session_id: &str) -> Option<Value> {
        if !safe_session_id(session_id) {
            return None;
        }
        let meta = self.read_meta(session_id)?;
        let paths = self.paths(session_id)?;
        let mut data = String::new();
        for segment in [&paths.previous, &paths.current] {
            // A missing or unreadable segment is a gap, not a reason to serve
            // nothing; `retainedFromOffset` already says to expect one.
            if let Ok(text) = fs::read_to_string(segment) {
                data.push_str(&text);
            }
        }
        let retained_from_offset = meta
            .get("retainedFromOffset")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let lost_ranges = meta.get("lostRanges").cloned().unwrap_or(json!([]));
        let has_lost_ranges = lost_ranges
            .as_array()
            .is_some_and(|ranges| !ranges.is_empty());
        Some(json!({
            "sessionId": session_id,
            "data": data,
            "startedAt": meta.get("startedAt").cloned().unwrap_or(Value::Null),
            "endedAt": meta.get("endedAt").cloned().unwrap_or(Value::Null),
            "exitCode": meta.get("exitCode").cloned().unwrap_or(Value::Null),
            "shell": meta.get("shell").cloned().unwrap_or(Value::Null),
            "cwd": meta.get("cwd").cloned().unwrap_or(Value::Null),
            "workspaceRoot": meta.get("workspaceRoot").cloned().unwrap_or(Value::Null),
            "workspaceId": meta.get("workspaceId").cloned().unwrap_or(Value::Null),
            "owner": meta.get("owner").cloned().unwrap_or(Value::Null),
            "producedBytes": meta.get("producedBytes").cloned().unwrap_or(json!(0)),
            "retainedFromOffset": retained_from_offset,
            // True when the head rotated away, or a write failed, and `data`
            // is not the whole session; `lostRanges` names the failed spans.
            "truncated": retained_from_offset > 0 || has_lost_ranges,
            "lostRanges": lost_ranges,
            "redacted": meta.get("redacted") == Some(&json!(true)),
        }))
    }
}

/// The `startedAt` / `endedAt` shape: UTC, milliseconds, `Z`.
fn iso_utc(at: time::OffsetDateTime) -> String {
    let at = at.to_offset(time::UtcOffset::UTC);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.millisecond(),
    )
}

pub struct TranscriptOpen<'a> {
    pub started_at: &'a str,
    pub shell: &'a str,
    pub cwd: &'a str,
    pub workspace_root: &'a str,
    /// The project the shell was opened in (ui-1141): several may share a folder.
    pub workspace_id: Option<&'a str>,
    pub owner: Value,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn owner() -> Value {
        json!({
            "kind": "user", "seam": "user_terminal_ui",
            "agentId": Value::Null, "agentLabel": Value::Null, "agentRunId": Value::Null
        })
    }

    fn open_store(root: PathBuf) -> TranscriptStore {
        let mut store = TranscriptStore::new(Some(root));
        store.open(
            "pty_1",
            TranscriptOpen {
                started_at: "2026-08-30T09:00:00.000Z",
                shell: "powershell",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: owner(),
            },
        );
        store
    }

    /// Z1: frames that did not fit the journal's queue are a recorded gap, and
    /// the frames queued before them are still written first.
    #[test]
    fn z1_frames_past_the_journal_budget_are_a_recorded_gap() {
        use super::super::pty::transcript_journal::TranscriptJournal;
        let directory = tempdir().expect("tempdir");
        let journal = TranscriptJournal::with_budget(open_store(directory.path().to_path_buf()), 4);
        let disk = journal.store().lock().expect("store");
        journal.append("pty_1", "abc", 3); // queued
        journal.append("pty_1", "def", 6); // over the budget: missing
        drop(disk);
        assert!(journal.drained(std::time::Duration::from_secs(5)));
        journal.append("pty_1", "ghi", 9);
        let record = journal.lock().expect("store").read("pty_1").expect("transcript");
        assert_eq!(record["data"], json!("ghi"), "kept text after the gap starts fresh");
        assert_eq!(record["lostRanges"], json!([{ "fromOffset": 3, "toOffset": 6 }]));
    }

    #[test]
    fn a_session_that_produced_nothing_still_leaves_a_record_that_it_ran() {
        let directory = tempdir().expect("tempdir");
        let store = open_store(directory.path().to_path_buf());
        let record = store.read("pty_1").expect("transcript");
        assert_eq!(record["sessionId"], json!("pty_1"));
        assert_eq!(record["data"], json!(""));
        assert_eq!(record["truncated"], json!(false));
        // The proof a reader must not have to assume.
        assert_eq!(record["redacted"], json!(true));
    }

    #[test]
    fn z1_disjoint_drops_are_recorded_when_the_writer_catches_up_after_close() {
        use super::super::pty::transcript_journal::TranscriptJournal;
        let directory = tempdir().unwrap();
        let journal = TranscriptJournal::with_budget(open_store(directory.path().to_owned()), 4);
        let disk = journal.store().lock().unwrap();
        journal.append("pty_1", "a", 1);
        journal.append("pty_1", "12345", 6);
        journal.append("pty_1", "b", 7);
        journal.append("pty_1", "67890", 12);
        journal.close("pty_1", "2026-12-04T10:00:00.000Z", Some(0), 12, false);
        drop(disk);
        journal.drain_for_quit().unwrap();
        let store = TranscriptStore::new(Some(directory.path().to_owned()));
        let transcript = store.read("pty_1").unwrap();
        assert_eq!(transcript["data"], "b");
        assert_eq!(transcript["lostRanges"], json!([
            {"fromOffset": 1, "toOffset": 6}, {"fromOffset": 7, "toOffset": null}
        ]));
        assert_eq!(store.restart_ended_record("pty_1").unwrap()["producedBytes"], 12);
    }

    /// One damaged record costs its own session, never the whole list: the
    /// Terminal reads `pty.list` as one snapshot and refuses a bad row.
    #[test]
    fn a_damaged_ended_record_is_left_out_of_the_restored_list() {
        let directory = tempdir().unwrap();
        let mut store = open_store(directory.path().to_owned());
        store.close("pty_1", "2026-08-30T09:30:00.000Z", Some(0), 0, false);
        assert!(store.restart_ended_record("pty_1").is_some());
        let file = directory.path().join("pty_1.json");
        let saved = fs::read_to_string(&file).unwrap();
        for (field, value) in [
            ("shell", json!("fish")), ("owner", json!({ "kind": "user" })), ("startedAt", json!("2026-08-30 09:00")),
            ("endedAt", json!("2026-08-30T09:30:00Z")), ("cwd", json!("x".repeat(32_768))), ("workspaceRoot", json!(null)),
            ("workspaceId", json!("")), ("exitCode", json!(1.5)), ("producedBytes", json!(u64::MAX)),
        ] {
            let mut meta: Value = serde_json::from_str(&saved).unwrap();
            meta[field] = value;
            fs::write(&file, meta.to_string()).unwrap();
            assert!(store.restart_ended_record("pty_1").is_none(), "{field}");
        }
    }

    #[test]
    fn quit_retries_a_failed_close_metadata_write_and_update_returns_on_its_deadline() {
        use super::super::pty::transcript_journal::TranscriptJournal;
        let directory = tempdir().unwrap();
        let mut store = open_store(directory.path().to_owned());
        let stage = store.paths("pty_1").unwrap().meta;
        fs::remove_file(&stage).unwrap();
        fs::create_dir(&stage).unwrap();
        store.close("pty_1", "2026-12-04T10:00:00.000Z", Some(0), 0, false);
        let journal = TranscriptJournal::new(store);
        assert!(journal.drain_for_quit().is_err());
        fs::remove_dir(stage).unwrap();
        let disk = journal.store().lock().unwrap();
        assert!(journal.flush(Some(std::time::Duration::from_millis(30))).is_err());
        drop(disk);
        journal.drain_for_quit().unwrap();
        let next = TranscriptStore::new(Some(directory.path().to_owned()));
        assert_eq!(next.sessions_ended_on_their_own(), ["pty_1"]);
    }

    #[test]
    fn appended_frames_read_back_in_order_and_carry_the_produced_offset() {
        let directory = tempdir().expect("tempdir");
        let mut store = open_store(directory.path().to_path_buf());
        store.append("pty_1", "hello ", 6);
        store.append("pty_1", "world", 11);
        let record = store.read("pty_1").expect("transcript");
        assert_eq!(record["data"], json!("hello world"));
        assert_eq!(record["producedBytes"], json!(11));
        assert_eq!(record["truncated"], json!(false));
    }

    #[test]
    fn rotation_bounds_the_session_and_says_the_head_is_gone() {
        let directory = tempdir().expect("tempdir");
        let mut store =
            TranscriptStore::with_bounds(directory.path().to_path_buf(), 8, MAX_SESSIONS);
        store.open(
            "pty_1",
            TranscriptOpen {
                started_at: "2026-08-30T09:00:00.000Z",
                shell: "cmd",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: owner(),
            },
        );
        // The FIRST rotation loses nothing: the filled segment becomes
        // `previous` and is still served, so the transcript is still complete.
        store.append("pty_1", "aaaaaaaa", 8);
        store.append("pty_1", "bbbb", 12);
        let record = store.read("pty_1").expect("transcript");
        assert_eq!(record["data"], json!("aaaaaaaabbbb"));
        assert_eq!(record["truncated"], json!(false));
        assert_eq!(record["retainedFromOffset"], json!(0));

        // The SECOND rotation overwrites `previous`, and THAT is when the head
        // is really gone — so that is when the record must stop claiming to be
        // complete. Two segments is the whole per-session allowance.
        store.append("pty_1", "cccccccc", 20);
        store.append("pty_1", "dd", 22);
        let record = store.read("pty_1").expect("transcript");
        assert_eq!(record["truncated"], json!(true));
        assert_eq!(record["retainedFromOffset"], json!(8));
        // The first eight bytes are unreachable, and the record says so rather
        // than serving a stream that silently starts in the middle.
        assert_eq!(record["data"], json!("bbbbccccccccdd"));
    }

    #[test]
    fn the_session_budget_evicts_the_oldest_transcript_not_the_live_one() {
        let directory = tempdir().expect("tempdir");
        let mut store =
            TranscriptStore::with_bounds(directory.path().to_path_buf(), MAX_SEGMENT_BYTES, 2);
        for (index, session) in ["pty_a", "pty_b", "pty_c"].iter().enumerate() {
            store.open(
                session,
                TranscriptOpen {
                    started_at: &format!("2026-08-30T09:0{index}:00.000Z"),
                    shell: "cmd",
                    cwd: "C:\\work",
                    workspace_root: "C:\\work",
                    workspace_id: None,
                    owner: owner(),
                },
            );
        }
        // The oldest is the one that went; the two newest are still readable.
        assert!(store.read("pty_a").is_none(), "the budget was not enforced");
        assert!(store.read("pty_b").is_some());
        assert!(store.read("pty_c").is_some());
    }

    #[test]
    fn a_reused_session_id_never_appends_to_a_strangers_transcript() {
        let directory = tempdir().expect("tempdir");
        let mut store = open_store(directory.path().to_path_buf());
        store.append("pty_1", "first run", 9);
        store.open(
            "pty_1",
            TranscriptOpen {
                started_at: "2026-08-30T10:00:00.000Z",
                shell: "cmd",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: owner(),
            },
        );
        assert_eq!(store.read("pty_1").expect("transcript")["data"], json!(""));
    }

    #[test]
    fn a_session_a_previous_instance_left_open_is_recorded_as_ended_once() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path().to_path_buf();
        {
            // The previous instance: pty_1 still running when it went away,
            // pty_2 closed with its exit code.
            let mut previous = open_store(root.clone());
            previous.append("pty_1", "still running", 13);
            previous.open(
                "pty_2",
                TranscriptOpen {
                    started_at: "2026-08-30T09:10:00.000Z",
                    shell: "cmd",
                    cwd: "C:\\work",
                    workspace_root: "C:\\work",
                    workspace_id: None,
                    owner: owner(),
                },
            );
            previous.close("pty_2", "2026-08-30T09:30:00.000Z", Some(0), 0, true);
        }
        let mut next = TranscriptStore::new(Some(root));
        assert_eq!(
            next.end_sessions_of_previous_instance(),
            vec!["pty_1".to_owned()]
        );
        let record = next.read("pty_1").expect("transcript");
        let ended_at = record["endedAt"].as_str().expect("endedAt is recorded");
        assert_eq!(ended_at.len(), "2026-08-30T09:00:00.000Z".len());
        assert!(
            ended_at.ends_with('Z') && ended_at > "2026-08-30T09:00:00.000Z",
            "{ended_at}"
        );
        assert_eq!(record["exitCode"], Value::Null, "nobody saw how it ended");
        assert_eq!(
            record["data"],
            json!("still running"),
            "the scrollback is kept"
        );
        let closed = next.read("pty_2").expect("transcript");
        assert_eq!(closed["endedAt"], json!("2026-08-30T09:30:00.000Z"));
        assert_eq!(closed["exitCode"], json!(0));
        // f39: the shell left open comes back as an ended session with its owner;
        // the one that was closed is not brought back.
        let restored = next.restart_ended_record("pty_1").expect("restart record");
        assert_eq!(restored["state"], json!("ended"));
        assert_eq!(restored["endedAt"], json!(ended_at));
        assert_eq!(restored["producedBytes"], json!(13));
        assert_eq!(restored["closedByUser"], json!(false));
        assert_eq!(restored["pid"], json!(0));
        assert_eq!(restored["owner"], record["owner"]);

        // Once; and a session this instance opened is its own, live.
        assert!(next.end_sessions_of_previous_instance().is_empty());
        next.open(
            "pty_3",
            TranscriptOpen {
                started_at: "2026-08-30T10:00:00.000Z",
                shell: "cmd",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: owner(),
            },
        );
        assert!(next.end_sessions_of_previous_instance().is_empty());
        assert_eq!(
            next.read("pty_3").expect("transcript")["endedAt"],
            Value::Null
        );
    }

    /// ui-1141 (9 Nov 2026): several projects may share one folder, so a
    /// transcript records the project its shell was opened in. A record written
    /// before that has no such key and still reads back, by its folder alone.
    #[test]
    fn a_transcript_keeps_its_project_and_an_older_one_still_reads_by_folder() {
        let directory = tempdir().expect("tempdir");
        let mut store = TranscriptStore::new(Some(directory.path().to_path_buf()));
        store.open(
            "pty_a",
            TranscriptOpen {
                started_at: "2026-11-09T09:00:00.000Z",
                shell: "powershell",
                cwd: "C:\\shared",
                workspace_root: "C:\\shared",
                workspace_id: Some("ws_travel_west"),
                owner: owner(),
            },
        );
        store.append("pty_a", "hello", 5);
        let read = store.read("pty_a").expect("transcript");
        assert_eq!(read["workspaceId"], json!("ws_travel_west"));
        assert_eq!(read["workspaceRoot"], json!("C:\\shared"));
        assert_eq!(read["data"], json!("hello"));

        // A record from before: its meta has no workspaceId at all.
        let meta_path = directory.path().join("pty_a.json");
        let mut meta: Value =
            serde_json::from_slice(&std::fs::read(&meta_path).expect("meta")).expect("json");
        meta.as_object_mut().expect("object").remove("workspaceId");
        std::fs::write(&meta_path, serde_json::to_vec(&meta).expect("bytes")).expect("write");
        let older = TranscriptStore::new(Some(directory.path().to_path_buf()));
        let read = older
            .read("pty_a")
            .expect("an older transcript still reads");
        assert_eq!(read["workspaceId"], Value::Null);
        assert_eq!(
            read["workspaceRoot"],
            json!("C:\\shared"),
            "matched by its folder"
        );
        assert_eq!(read["data"], json!("hello"));
    }

    #[test]
    fn a_disabled_store_answers_nothing_rather_than_inventing_a_location() {
        let mut store = TranscriptStore::new(None);
        assert!(!store.open(
            "pty_1",
            TranscriptOpen {
                started_at: "2026-08-30T09:00:00.000Z",
                shell: "cmd",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: owner(),
            }
        ));
        assert!(store.read("pty_1").is_none());
    }

    #[test]
    fn an_unsafe_session_id_never_builds_a_path() {
        let directory = tempdir().expect("tempdir");
        let mut store = TranscriptStore::new(Some(directory.path().to_path_buf()));
        for hostile in ["../escape", "pty 1", "", &"x".repeat(65)] {
            assert!(
                !store.open(
                    hostile,
                    TranscriptOpen {
                        started_at: "2026-08-30T09:00:00.000Z",
                        shell: "cmd",
                        cwd: "C:\\work",
                        workspace_root: "C:\\work",
                        workspace_id: None,
                        owner: owner(),
                    }
                ),
                "accepted {hostile}"
            );
            assert!(store.read(hostile).is_none());
        }
    }

    /// Astra 3 Dec 2026, Z1 P2: one terminal's refused write used to disable
    /// the shared store, so every other terminal stopped recording until the
    /// app restarted. Now only that session loses the frame, it resumes on the
    /// next one, and its transcript names the gap.
    #[test]
    fn one_terminals_failed_write_costs_only_its_own_frames_and_names_the_gap() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path().to_path_buf();
        let mut store = TranscriptStore::new(Some(root.clone()));
        for session in ["pty_a", "pty_b"] {
            assert!(store.open(
                session,
                TranscriptOpen {
                    started_at: "2026-12-03T18:00:00.000Z",
                    shell: "powershell",
                    cwd: "C:\\work",
                    workspace_root: "C:\\work",
                    workspace_id: None,
                    owner: owner(),
                },
            ));
        }
        store.append("pty_a", "a1|", 3);
        store.append("pty_b", "b1|", 3);

        // A's segment becomes unwritable (a folder where the file was).
        let a_current = root.join("pty_a.transcript");
        fs::remove_file(&a_current).expect("remove A segment");
        fs::create_dir(&a_current).expect("block A segment");
        store.append("pty_a", "a2|", 6);
        store.append("pty_b", "b2|", 6);

        // The disk recovers for A.
        fs::remove_dir(&a_current).expect("unblock A segment");
        store.append("pty_a", "a3|", 9);
        store.append("pty_b", "b3|", 9);

        let b = store.read("pty_b").expect("B transcript");
        assert_eq!(b["data"], json!("b1|b2|b3|"), "B keeps recording");
        assert_eq!(b["truncated"], json!(false));
        assert_eq!(b["lostRanges"], json!([]));

        let a = store.read("pty_a").expect("A transcript");
        assert_eq!(a["data"], json!("a3|"), "A resumes after the failure");
        assert_eq!(a["producedBytes"], json!(9));
        assert_eq!(
            a["retainedFromOffset"],
            json!(6),
            "the replay reports bytes 0..6 as missing"
        );
        assert_eq!(
            a["truncated"],
            json!(true),
            "A says its history is incomplete"
        );
        assert_eq!(a["lostRanges"], json!([{ "fromOffset": 3, "toOffset": 6 }]));

        // A new terminal opened after the failure still records.
        assert!(store.open(
            "pty_c",
            TranscriptOpen {
                started_at: "2026-12-03T18:01:00.000Z",
                shell: "powershell",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: owner(),
            },
        ));
        store.append("pty_c", "c1|", 3);
        assert_eq!(
            store.read("pty_c").expect("C transcript")["data"],
            json!("c1|")
        );
    }
}

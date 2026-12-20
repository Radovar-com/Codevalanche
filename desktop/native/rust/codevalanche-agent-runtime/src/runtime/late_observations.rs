//! n10 T3 (Sol queue row 59, integrator's option A, 15 Nov 2026): what a
//! native CLI reports after its run already answered (a stop hook failing
//! on stderr, for example) goes in its own durable channel, one JSON line
//! per chunk, next to the journal. The run's terminal answer, its events
//! and its lease stay closed: nothing is appended to the run, no restart
//! follows and the answer is never touched. Missions reads the channel and
//! tells the coordinator once per occurrence.
//!
//! RV4 E-F1: the channel is a diagnostic. Writing it is best-effort and can
//! never fail the run's sink (a full disk or a locked file must not end a
//! kept-alive CLI's session). RV4 E-F2: the chunks of one run within
//! `FOLD_WINDOW` are one occurrence (one row, one event), up to
//! `LATE_TEXT_MAX_BYTES`; the next occurrence number is kept in memory, so a
//! chunk never re-reads the file.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::NativeRuntime;
use crate::error::{AgentError, AgentResult};

/// The longest text one occurrence keeps (the CLI's stderr can be large).
pub const LATE_TEXT_MAX_BYTES: usize = 16 * 1024;
/// Chunks of one run closer than this to its occurrence's first chunk join it.
pub const FOLD_WINDOW: Duration = Duration::from_secs(60);
const FOLDER: &str = "late-observations";

fn fail(code: &'static str) -> AgentError {
    AgentError::new(500, code, code)
}

/// The occurrence a run's chunks are folding into.
#[derive(Clone)]
struct Open {
    occurrence: u64,
    id: String,
    started: Instant,
    bytes: usize,
}

/// Per channel file: the occurrence still open (and the last number used).
fn open_occurrences() -> &'static Mutex<HashMap<PathBuf, Open>> {
    static OPEN: OnceLock<Mutex<HashMap<PathBuf, Open>>> = OnceLock::new();
    OPEN.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A run id is the file's name: only its safe characters are kept.
fn file_name(run_id: &str) -> String {
    let safe: String = run_id.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '_' }).collect();
    let digest = Sha256::digest(run_id.as_bytes());
    let short: String = digest.iter().take(6).map(|b| format!("{b:02x}")).collect();
    format!("{safe}-{short}.jsonl")
}

/// At most `max` bytes of `text`, cut on a character boundary.
fn bounded(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn occurrence_id(run_id: &str, occurrence: u64) -> String {
    Sha256::digest(format!("{run_id}\0{occurrence}").as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

impl NativeRuntime {
    fn late_path(&self, run_id: &str) -> PathBuf {
        self.store.journal_root().join(FOLDER).join(file_name(run_id))
    }

    /// RV4 E-F1: records a late chunk of `run_id` and never fails the
    /// caller: a write that cannot be made is logged and dropped.
    pub(crate) fn note_late_observation(&self, run_id: &str, tool: &Value, kind: &str, text: &str, at: &str) {
        if let Err(error) = self.record_late_observation(run_id, tool, kind, text, at) {
            eprintln!("late_observation_dropped run={run_id} code={}", error.code);
        }
    }

    /// Appends one late chunk of `run_id` to its open occurrence, or opens
    /// the next one. Returns the line written (`None`: the occurrence is
    /// already full). The caller holds the run's transitions lock.
    /// `occurrenceId` is stable: the run and its occurrence number.
    pub(crate) fn record_late_observation(&self, run_id: &str, tool: &Value, kind: &str, text: &str, at: &str) -> AgentResult<Option<Value>> {
        let path = self.late_path(run_id);
        let mut open = open_occurrences().lock().unwrap_or_else(|p| p.into_inner());
        let current = match open.get(&path) {
            Some(o) if o.started.elapsed() < FOLD_WINDOW => o.clone(),
            previous => {
                // Read once per run and app start, never per chunk.
                let last = match previous {
                    Some(o) => o.occurrence,
                    None => self.late_lines(run_id)?.iter().filter_map(|l| l["occurrence"].as_u64()).max().unwrap_or(0),
                };
                let occurrence = last + 1;
                Open { occurrence, id: occurrence_id(run_id, occurrence), started: Instant::now(), bytes: 0 }
            }
        };
        let room = LATE_TEXT_MAX_BYTES.saturating_sub(current.bytes);
        let content = bounded(text, room);
        let mut next = current.clone();
        next.bytes += content.len();
        open.insert(path.clone(), next);
        if content.is_empty() {
            return Ok(None);
        }
        let entry = json!({
            "occurrenceId": current.id,
            "occurrence": current.occurrence,
            "runId": run_id,
            "toolCallId": tool["toolCallId"],
            "capabilityId": tool["capabilityId"],
            "kind": kind,
            "content": content,
            "at": at,
        });
        std::fs::create_dir_all(path.parent().ok_or_else(|| fail("late_observation_path"))?).map_err(|_| fail("late_observation_write_failed"))?;
        let mut file = codevalanche_fs_journal::atomic::open_append(&path).map_err(|_| fail("late_observation_write_failed"))?;
        file.write_all(format!("{entry}\n").as_bytes()).map_err(|_| fail("late_observation_write_failed"))?;
        file.sync_data().map_err(|_| fail("late_observation_write_failed"))?;
        Ok(Some(entry))
    }

    /// The chunk lines of `run_id`, oldest first. A line cut by a crash in
    /// the middle of a write is skipped, never fatal.
    fn late_lines(&self, run_id: &str) -> AgentResult<Vec<Value>> {
        let text = match std::fs::read_to_string(self.late_path(run_id)) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(_) => return Err(fail("late_observation_read_failed")),
        };
        Ok(text.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).filter(|v| v["runId"] == run_id).collect())
    }

    /// Every late occurrence of `run_id`, oldest first: its chunks joined
    /// (at most `LATE_TEXT_MAX_BYTES`), the time of its first chunk and how
    /// many chunks it holds.
    pub fn late_observations(&self, run_id: &str) -> AgentResult<Vec<Value>> {
        let mut out: Vec<Value> = Vec::new();
        for line in self.late_lines(run_id)? {
            let Some(id) = line["occurrenceId"].as_str() else { continue };
            match out.iter_mut().find(|o| o["occurrenceId"] == id) {
                Some(occurrence) => {
                    let joined = format!("{}{}", occurrence["content"].as_str().unwrap_or_default(), line["content"].as_str().unwrap_or_default());
                    occurrence["content"] = json!(bounded(&joined, LATE_TEXT_MAX_BYTES));
                    occurrence["chunks"] = json!(occurrence["chunks"].as_u64().unwrap_or(1) + 1);
                }
                None => {
                    let mut first = line.clone();
                    first["chunks"] = json!(1);
                    out.push(first);
                }
            }
        }
        Ok(out)
    }

    /// Test seam (RV4 E-F1): how many events the settled run keeps for its
    /// next turn.
    #[doc(hidden)]
    pub fn retained_event_count_for_tests(&self, run_id: &str) -> usize {
        self.owned.lock().map(|owned| owned.get(run_id).map_or(0, |run| run.retained_events.len())).unwrap_or(0)
    }

    /// Test seam: closes `run_id`'s open occurrence as if `FOLD_WINDOW` had
    /// passed, so the next chunk opens the next one.
    #[doc(hidden)]
    pub fn close_late_occurrence_for_tests(&self, run_id: &str) {
        let path = self.late_path(run_id);
        if let Some(open) = open_occurrences().lock().unwrap_or_else(|p| p.into_inner()).get_mut(&path) {
            open.started = Instant::now() - FOLD_WINDOW;
        }
    }
}

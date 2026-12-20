//! The document store's queue, independent of any profile or filesystem. The
//! host performs each returned atomic write and reports completion. Several
//! saves before a write begins coalesce; saves during a write keep only the
//! newest pending document, and all callers receive the final write's outcome.
use super::{read_document, serialize, text};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Debug)]
pub struct WriteRequest {
    pub batch_id: u64,
    pub sequence: u64,
    pub file_path: String,
    pub text: String,
}
pub struct WatchWriteQueue {
    file_path: String,
    pending: Option<String>,
    writing: Option<(u64, u64)>,
    flushing: bool,
    batch_id: u64,
    sequence: u64,
    outcomes: BTreeMap<u64, bool>,
}
impl WatchWriteQueue {
    pub fn new(file_path: String) -> Self {
        Self {
            file_path,
            pending: None,
            writing: None,
            flushing: false,
            batch_id: 0,
            sequence: 0,
            outcomes: BTreeMap::new(),
        }
    }
    pub fn save(&mut self, entries: &[Value], saved_at: &str) -> u64 {
        self.pending = Some(serialize(entries, saved_at));
        if !self.flushing {
            self.batch_id += 1;
            self.flushing = true;
        }
        self.batch_id
    }
    pub fn begin_write(&mut self) -> Option<WriteRequest> {
        if self.writing.is_some() {
            return None;
        }
        let document = self.pending.take()?;
        self.sequence += 1;
        self.writing = Some((self.batch_id, self.sequence));
        Some(WriteRequest {
            batch_id: self.batch_id,
            sequence: self.sequence,
            file_path: self.file_path.clone(),
            text: document,
        })
    }
    /// The error is its public errno/name (EPERM, Error), never a document or a
    /// possibly sensitive exception message. Stale completions do nothing.
    pub fn complete_write(&mut self, request: &WriteRequest, error: Option<&str>) -> Option<Value> {
        if self.writing != Some((request.batch_id, request.sequence)) {
            return None;
        }
        self.writing = None;
        if self.pending.is_none() {
            self.flushing = false;
            self.outcomes.insert(request.batch_id, error.is_none());
        }
        error.map(|reason|json!({"event":"pull_request_watches_save_failed","reason":reason,"filePath":self.file_path}))
    }
    pub fn outcome(&self, batch_id: u64) -> Option<bool> {
        self.outcomes.get(&batch_id).copied()
    }
}

/// A total read: missing is empty and quiet; invalid/unreadable documents are
/// empty plus one log event. Actual reads are owned by the caller's store port.
pub fn load(file_path: &str, read: Result<&str, &str>) -> (Vec<Value>, Option<Value>) {
    let ignored = |reason: String| {
        Some(json!({"event":"pull_request_watches_ignored","reason":reason,"filePath":file_path}))
    };
    match read {
        Err("ENOENT") => (vec![], None),
        Err(reason) => (vec![], ignored(format!("unreadable:{reason}"))),
        Ok(raw) => {
            let parsed = read_document(raw);
            if parsed["ok"] == true {
                (parsed["entries"].as_array().unwrap().clone(), None)
            } else {
                (vec![], ignored(text(&parsed["reason"]).to_owned()))
            }
        }
    }
}

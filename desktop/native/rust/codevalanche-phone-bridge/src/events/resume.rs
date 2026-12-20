//! Resume for the long-lived event stream (agent C, `eventStreamResume.mjs` on
//! opus/reconectare-17d).
//!
//! A client that sends `Last-Event-ID: <seq>` opts into resume. Events after
//! that seq are replayed when the gap is small (<= 128 events and <= 1 MB); a
//! larger gap gets ONE `snapshot` event (the head sequence plus the latest
//! event) and the stream continues live from the head, so the client reloads
//! the run once instead of draining a long backlog. A client without
//! `Last-Event-ID` keeps the old `since` behaviour unchanged.

use crate::policy::js::{json_byte_len, safe_integer};
use serde_json::Value;

pub const HEARTBEAT_IDLE_MS: u64 = 20_000;
pub const MAX_REPLAY_EVENTS: usize = 128;
pub const MAX_REPLAY_BYTES: usize = 1024 * 1024;

/// `Last-Event-ID` → a non-negative safe integer, or `None` when absent/invalid.
pub fn read_last_event_id(value: Option<&str>) -> Option<u64> {
    let value = value?;
    if value.is_empty() || value.len() > 16 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse::<u64>().ok().filter(|seq| *seq <= 9_007_199_254_740_991)
}

#[derive(Clone, Debug, PartialEq)]
pub enum ResumePlan {
    /// Nothing missed.
    Live { head_seq: u64 },
    /// Replay these events, in order.
    Replay { events: Vec<Value>, head_seq: u64, bytes: usize },
    /// Too much missed: one snapshot of the head instead.
    Snapshot { head_seq: u64, latest: Value, skipped: usize },
}

fn seq_of(event: &Value) -> Option<u64> {
    event.get("seq").and_then(safe_integer).filter(|seq| *seq >= 0).map(|seq| seq as u64)
}

/// What to send a client resuming after `last_seq`, given the run's events.
pub fn resume_plan(events: &[Value], last_seq: u64, max_events: usize, max_bytes: usize) -> ResumePlan {
    let mut fresh: Vec<&Value> = events.iter().filter(|event| seq_of(event).is_some_and(|seq| seq > last_seq)).collect();
    fresh.sort_by_key(|event| seq_of(event).unwrap_or(0));
    let Some(last) = fresh.last() else { return ResumePlan::Live { head_seq: last_seq } };
    let head_seq = seq_of(last).unwrap_or(last_seq);
    let mut bytes = 0;
    for event in &fresh {
        bytes += json_byte_len(event);
        if fresh.len() > max_events || bytes > max_bytes {
            return ResumePlan::Snapshot { head_seq, latest: (*last).clone(), skipped: fresh.len() };
        }
    }
    ResumePlan::Replay { events: fresh.into_iter().cloned().collect(), head_seq, bytes }
}

//! The retained-output ring and the cursor replay it serves.
//!
//! Ports `lib/desktop/codevalancheDesktopPtyReplayCursor.cjs`. Pure arithmetic
//! over a bounded buffer, so it moves rather than being called through a host.
//!
//! WHY A TYPED ANSWER AND NOT A BUFFER. There is deliberately no "give me the
//! whole buffer" call. That shape is what let a reattach duplicate a screen (the
//! buffer overlaps what live frames already delivered) and silently truncate a
//! session (the buffer's head had been evicted, and a bare string cannot say
//! so). Callers state the offset they have rendered and get a typed outcome; the
//! answers that cannot be served cleanly carry no bytes at all.

use serde::Serialize;
use super::pty_plan::fields::{member, record, Field};

/// One megabyte of retained output per session, matching the Electron runtime's
/// `DEFAULT_MAX_SCROLLBACK_BYTES`.
pub const DEFAULT_MAX_RETAINED_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayStatus {
    Exact,
    Gap,
    AheadOfProduction,
    UnalignedCursor,
    UnknownSession,
}

impl ReplayStatus {
    pub fn wire(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Gap => "gap",
            Self::AheadOfProduction => "ahead_of_production",
            Self::UnalignedCursor => "unaligned_cursor",
            Self::UnknownSession => "unknown_session",
        }
    }
}

impl Serialize for ReplayStatus {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(self.wire())
    }
}
impl Field for ReplayStatus {
    fn schema() -> serde_json::Value {
        use ReplayStatus::*;
        serde_json::json!({"type":"string","enum":[Exact, Gap, AheadOfProduction, UnalignedCursor, UnknownSession]})
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayResult {
    pub status: ReplayStatus,
    pub requested_from_offset: u64,
    /// Where the served bytes start; `None` when the request was refused.
    pub from_offset: Option<u64>,
    /// Where the caller's cursor lands after writing `data`; `None` on refusal.
    pub to_offset: Option<u64>,
    pub data: String,
    /// Bytes that existed, were evicted, and can never be replayed.
    pub missing_bytes: u64,
    pub produced_bytes: u64,
    pub retained_from_offset: u64,
}

record!(@impl ReplayResult {
    status: ReplayStatus => "status",
    requested_from_offset: u64 => "requestedFromOffset",
    from_offset: Option<u64> => "fromOffset",
    to_offset: Option<u64> => "toOffset",
    data: String => "data",
    missing_bytes: u64 => "missingBytes",
    produced_bytes: u64 => "producedBytes",
    retained_from_offset: u64 => "retainedFromOffset",
});

impl ReplayResult {
    pub fn to_value(&self) -> serde_json::Value {
        serde_json::json!(self)
    }
}

#[derive(Debug, Clone)]
struct Entry {
    text: String,
    bytes: u64,
    start_offset: u64,
    end_offset: u64,
}

#[derive(Debug)]
pub struct ReplayLog {
    max_retained_bytes: usize,
    entries: Vec<Entry>,
    retained_bytes: u64,
    /// Offset of the oldest replayable byte. Only eviction moves it.
    pub retained_from_offset: u64,
    /// Offset just past the newest byte ever produced. Only append moves it.
    pub produced_bytes: u64,
    /// Lifetime total of bytes that fell out of the ring. Never cleared.
    pub evicted_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Placement {
    pub start_offset: u64,
    pub end_offset: u64,
    pub bytes: u64,
}

impl ReplayLog {
    pub fn new(max_retained_bytes: usize) -> Self {
        Self {
            max_retained_bytes: if max_retained_bytes == 0 {
                DEFAULT_MAX_RETAINED_BYTES
            } else {
                max_retained_bytes
            },
            entries: Vec::new(),
            retained_bytes: 0,
            retained_from_offset: 0,
            produced_bytes: 0,
            evicted_bytes: 0,
        }
    }

    pub fn retained_bytes(&self) -> u64 {
        self.retained_bytes
    }

    /// Appends output and evicts from the head until the budget is met.
    ///
    /// The newest entry is NEVER evicted, even if it alone exceeds the budget:
    /// emptying the ring to honour a byte budget throws away the only bytes the
    /// user is actually looking at. The overshoot is bounded by one chunk and is
    /// the deliberate trade.
    pub fn append(&mut self, text: &str) -> Placement {
        let start_offset = self.produced_bytes;
        if text.is_empty() {
            return Placement {
                start_offset,
                end_offset: start_offset,
                bytes: 0,
            };
        }
        let bytes = text.len() as u64;
        let end_offset = start_offset + bytes;
        self.entries.push(Entry {
            text: text.to_owned(),
            bytes,
            start_offset,
            end_offset,
        });
        self.retained_bytes += bytes;
        self.produced_bytes = end_offset;

        while self.retained_bytes > self.max_retained_bytes as u64 && self.entries.len() > 1 {
            let oldest = self.entries.remove(0);
            self.retained_bytes -= oldest.bytes;
            // The head is gone: say so in the offset, so a later replay from
            // before this point resolves to `gap` instead of quietly starting
            // mid-stream.
            self.retained_from_offset = oldest.end_offset;
            self.evicted_bytes += oldest.bytes;
        }

        Placement {
            start_offset,
            end_offset,
            bytes,
        }
    }

    fn refusal(&self, status: ReplayStatus, requested: u64) -> ReplayResult {
        ReplayResult {
            status,
            requested_from_offset: requested,
            // A refusal points nowhere and serves nothing. Handing back a usable
            // offset would invite the caller to treat a refusal as a resume.
            from_offset: None,
            to_offset: None,
            data: String::new(),
            missing_bytes: 0,
            produced_bytes: self.produced_bytes,
            retained_from_offset: self.retained_from_offset,
        }
    }

    /// Resolves a replay request. Fail-closed: an offset past production, or one
    /// landing inside a chunk, is refused before any byte is selected.
    pub fn resolve(&self, from_offset: u64) -> ReplayResult {
        if from_offset > self.produced_bytes {
            return self.refusal(ReplayStatus::AheadOfProduction, from_offset);
        }
        if from_offset < self.retained_from_offset {
            let data: String = self
                .entries
                .iter()
                .map(|entry| entry.text.as_str())
                .collect();
            return ReplayResult {
                status: ReplayStatus::Gap,
                requested_from_offset: from_offset,
                // Where the served bytes actually start — deliberately not the
                // request, so a caller cannot mistake the answer for a
                // contiguous resume.
                from_offset: Some(self.retained_from_offset),
                to_offset: Some(self.produced_bytes),
                data,
                missing_bytes: self.retained_from_offset - from_offset,
                produced_bytes: self.produced_bytes,
                retained_from_offset: self.retained_from_offset,
            };
        }

        let mut data = String::new();
        if from_offset != self.produced_bytes {
            let Some(index) = self
                .entries
                .iter()
                .position(|entry| entry.start_offset == from_offset)
            else {
                return self.refusal(ReplayStatus::UnalignedCursor, from_offset);
            };
            for entry in &self.entries[index..] {
                data.push_str(&entry.text);
            }
        }

        ReplayResult {
            status: ReplayStatus::Exact,
            requested_from_offset: from_offset,
            from_offset: Some(from_offset),
            to_offset: Some(self.produced_bytes),
            data,
            missing_bytes: 0,
            produced_bytes: self.produced_bytes,
            retained_from_offset: self.retained_from_offset,
        }
    }

    /// Serve the newest complete chunks within budget. A budgeted omission
    /// counts as a gap for this request, but leaves the retained log intact.
    pub fn resolve_bounded(&self, from_offset: u64, max_bytes: u64) -> ReplayResult {
        if from_offset > self.produced_bytes {
            return self.refusal(ReplayStatus::AheadOfProduction, from_offset);
        }
        let entry_at = |offset| self.entries.partition_point(|entry| entry.start_offset < offset);
        if (self.retained_from_offset..self.produced_bytes).contains(&from_offset)
            && self.entries.get(entry_at(from_offset)).map(|entry| entry.start_offset)
                != Some(from_offset)
        {
            return self.refusal(ReplayStatus::UnalignedCursor, from_offset);
        }
        let first = from_offset.max(self.produced_bytes.saturating_sub(max_bytes));
        let entries = &self.entries[entry_at(first)..];
        let start = entries.first().map_or(self.produced_bytes, |entry| entry.start_offset);
        ReplayResult {
            status: if start == from_offset { ReplayStatus::Exact } else { ReplayStatus::Gap },
            requested_from_offset: from_offset,
            from_offset: Some(start),
            to_offset: Some(self.produced_bytes),
            data: entries.iter().map(|entry| entry.text.as_str()).collect(),
            missing_bytes: start - from_offset,
            produced_bytes: self.produced_bytes,
            retained_from_offset: self.retained_from_offset,
        }
    }

    /// The answer for a session the host has no record of.
    pub fn unknown_session(from_offset: u64) -> ReplayResult {
        ReplayResult {
            status: ReplayStatus::UnknownSession,
            requested_from_offset: from_offset,
            from_offset: None,
            to_offset: None,
            data: String::new(),
            missing_bytes: 0,
            produced_bytes: 0,
            retained_from_offset: 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_replay_serves_only_whole_recent_chunks_and_keeps_the_legacy_log() {
        let mut log = ReplayLog::new(DEFAULT_MAX_RETAINED_BYTES);
        log.append(&"x".repeat(128 * 1024));
        let banner = log.append("Listening at http://127.0.0.1:42000/\r\n");
        let result = log.resolve_bounded(0, 64 * 1024);
        assert_eq!(result.status, ReplayStatus::Gap);
        assert_eq!(result.from_offset, Some(banner.start_offset));
        assert_eq!(result.to_offset, Some(banner.end_offset));
        assert_eq!(result.missing_bytes, banner.start_offset);
        assert_eq!(result.data.len() as u64, banner.bytes);
        assert!(log.resolve(0).data.len() > 64 * 1024);
        assert!(log.resolve_bounded(banner.end_offset, 64 * 1024).data.is_empty());
        assert_eq!(log.resolve_bounded(1, 64 * 1024).status, ReplayStatus::UnalignedCursor);
    }

    #[test]
    fn bounded_replay_of_a_single_oversize_chunk_advances_without_sending_data() {
        let mut log = ReplayLog::new(DEFAULT_MAX_RETAINED_BYTES);
        let oversized = log.append(&"ă".repeat(64 * 1024));
        let result = log.resolve_bounded(0, 64 * 1024);
        assert_eq!(result.status, ReplayStatus::Gap);
        assert_eq!(result.from_offset, Some(oversized.end_offset));
        assert_eq!(result.to_offset, Some(oversized.end_offset));
        assert_eq!(result.missing_bytes, oversized.bytes);
        assert!(result.data.is_empty());
    }

    #[test]
    fn offsets_number_the_published_stream_exactly_once() {
        let mut log = ReplayLog::new(DEFAULT_MAX_RETAINED_BYTES);
        assert_eq!(
            log.append("abc"),
            Placement {
                start_offset: 0,
                end_offset: 3,
                bytes: 3
            }
        );
        assert_eq!(
            log.append("de"),
            Placement {
                start_offset: 3,
                end_offset: 5,
                bytes: 2
            }
        );
        assert_eq!(log.produced_bytes, 5);
        // An empty chunk moves nothing: a frame with no bytes must not advance
        // a cursor a client will later replay from.
        assert_eq!(
            log.append(""),
            Placement {
                start_offset: 5,
                end_offset: 5,
                bytes: 0
            }
        );
        assert_eq!(log.produced_bytes, 5);
    }

    #[test]
    fn an_exact_cursor_resumes_and_a_cursor_at_the_head_serves_nothing() {
        let mut log = ReplayLog::new(DEFAULT_MAX_RETAINED_BYTES);
        log.append("abc");
        log.append("de");

        let resumed = log.resolve(3);
        assert_eq!(resumed.status, ReplayStatus::Exact);
        assert_eq!(resumed.data, "de");
        assert_eq!(resumed.from_offset, Some(3));
        assert_eq!(resumed.to_offset, Some(5));
        assert_eq!(resumed.missing_bytes, 0);

        // Caught up: a valid answer that serves no bytes.
        let caught_up = log.resolve(5);
        assert_eq!(caught_up.status, ReplayStatus::Exact);
        assert!(caught_up.data.is_empty());
        assert_eq!(caught_up.to_offset, Some(5));

        let fresh = log.resolve(0);
        assert_eq!(fresh.data, "abcde");
    }

    #[test]
    fn a_cursor_inside_a_chunk_or_past_production_is_refused_with_no_bytes() {
        let mut log = ReplayLog::new(DEFAULT_MAX_RETAINED_BYTES);
        log.append("abc");

        for (offset, expected) in [
            (1, ReplayStatus::UnalignedCursor),
            (2, ReplayStatus::UnalignedCursor),
            (99, ReplayStatus::AheadOfProduction),
        ] {
            let refused = log.resolve(offset);
            assert_eq!(refused.status, expected, "offset {offset}");
            // A refusal hands back NO bytes and NO usable offset.
            assert!(refused.data.is_empty());
            assert_eq!(refused.from_offset, None);
            assert_eq!(refused.to_offset, None);
        }
    }

    #[test]
    fn an_evicted_head_reports_a_gap_and_states_what_was_lost() {
        // Budget of 4 bytes: appending three 3-byte chunks evicts the first.
        let mut log = ReplayLog::new(4);
        log.append("aaa");
        log.append("bbb");
        log.append("ccc");
        assert_eq!(log.retained_from_offset, 6);
        assert_eq!(log.evicted_bytes, 6);

        let gapped = log.resolve(0);
        assert_eq!(gapped.status, ReplayStatus::Gap);
        // The answer says where the bytes it serves actually start, so a caller
        // cannot mistake it for a contiguous resume.
        assert_eq!(gapped.from_offset, Some(6));
        assert_eq!(gapped.missing_bytes, 6);
        assert_eq!(gapped.data, "ccc");
    }

    #[test]
    fn the_newest_chunk_survives_even_when_it_alone_exceeds_the_budget() {
        let mut log = ReplayLog::new(4);
        log.append(&"x".repeat(64));
        // Emptying the ring to honour a byte budget would throw away the only
        // bytes the user is looking at.
        assert_eq!(log.resolve(0).data.len(), 64);
        assert_eq!(log.retained_from_offset, 0);
    }

    #[test]
    fn an_unknown_session_carries_nothing_a_caller_could_resume_from() {
        let unknown = ReplayLog::unknown_session(17);
        assert_eq!(unknown.status, ReplayStatus::UnknownSession);
        assert_eq!(unknown.requested_from_offset, 17);
        assert_eq!(unknown.from_offset, None);
        assert_eq!(unknown.produced_bytes, 0);
        let encoded = unknown.to_value();
        assert_eq!(encoded["status"], serde_json::json!("unknown_session"));
        assert!(encoded["fromOffset"].is_null());
    }

    #[test]
    fn the_wire_form_matches_the_contract_the_renderer_reads() {
        let mut log = ReplayLog::new(DEFAULT_MAX_RETAINED_BYTES);
        log.append("hello");
        let encoded = log.resolve(0).to_value();
        for key in [
            "status",
            "requestedFromOffset",
            "fromOffset",
            "toOffset",
            "data",
            "missingBytes",
            "producedBytes",
            "retainedFromOffset",
        ] {
            assert!(
                encoded.get(key).is_some(),
                "{key} missing from the envelope"
            );
        }
        assert_eq!(encoded.as_object().unwrap().len(), 8);
    }
}

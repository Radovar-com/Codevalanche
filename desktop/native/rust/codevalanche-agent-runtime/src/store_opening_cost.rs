//! SPEED AUDIT ITEM 4 (2026-11-08). Opening the agents' store took 1.4 s of
//! every boot on the reference system (195 MB of calculated state), and main.log
//! only had the total. A cloud measurement split it over five steps, none
//! dominant: reading the file, verifying its proof, decompressing, parsing,
//! and rebuilding the runs. These are the same steps measured on the real
//! PC, so the next change goes to the step that costs, not a guess.
use super::snapshot::Metrics;
use serde_json::{json, Value};
use std::time::Duration;

pub(super) fn millis(elapsed: Duration) -> u64 {
    elapsed.as_millis() as u64
}

/// The steps of one opening: `readMs` reads the snapshot file, `openMs`
/// opens the journal and verifies the snapshot's proof, `restoreMs` builds
/// the state (from the snapshot, or from every event when there is none) and
/// `tailMs` replays the events written after the snapshot. `path` is how the
/// state was obtained:
/// `snapshot` (restored and the tail replayed), `replay` (no usable snapshot
/// file: every live event replayed), `rebuilt` (a snapshot that did not
/// restore, so a full replay) or `unsigned` (a legacy unsigned journal).
pub(super) struct Steps {
    pub path: &'static str,
    pub read_ms: u64,
    pub open_ms: u64,
    pub restore_ms: u64,
    pub tail_ms: u64,
    pub tail_events: usize,
    pub rebuild_ms: Option<u64>,
}

impl Default for Steps {
    fn default() -> Self {
        Self {
            path: "replay",
            read_ms: 0,
            open_ms: 0,
            restore_ms: 0,
            tail_ms: 0,
            tail_events: 0,
            rebuild_ms: None,
        }
    }
}

impl Steps {
    /// Runs `work` and adds its time to the step `slot` names.
    pub fn step<R>(
        &mut self,
        slot: impl FnOnce(&mut Self) -> &mut u64,
        work: impl FnOnce() -> R,
    ) -> R {
        let started = std::time::Instant::now();
        let answer = work();
        *slot(self) += millis(started.elapsed());
        answer
    }

    pub fn finish(self, total: Duration, metrics: &Metrics) -> Value {
        json!({
            "path": self.path,
            "totalMs": millis(total),
            "readMs": self.read_ms,
            "openMs": self.open_ms,
            "restoreMs": self.restore_ms,
            "tailMs": self.tail_ms,
            "tailEvents": self.tail_events,
            "rebuildMs": self.rebuild_ms,
            "rawBytes": metrics.raw_bytes,
            "compressedBytes": metrics.compressed_bytes,
        })
    }
}

//! Private display overlay. Canonical history and authority never read originals.
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
const MAX_RUNS: usize = 32;
const MAX_CHARS: usize = 8 * 1024 * 1024;
const GRACE_MS: u64 = 120_000;
struct Entry {
    kind: String,
    original: String,
    persisted: String,
    chars: usize,
}
struct Run {
    id: String,
    entries: HashMap<u64, Entry>,
    ended_at: Option<u64>,
}
#[derive(Default)]
pub(crate) struct LiveOriginals {
    runs: VecDeque<Run>,
    chars: usize,
}
impl LiveOriginals {
    fn remove(&mut self, index: usize) {
        if let Some(run) = self.runs.remove(index) {
            self.chars -= run.entries.values().map(|entry| entry.chars).sum::<usize>();
        }
    }
    fn sweep(&mut self, now: u64) {
        let mut index = 0;
        while index < self.runs.len() {
            if self.runs[index]
                .ended_at
                .is_some_and(|ended| now.saturating_sub(ended) > GRACE_MS)
            {
                self.remove(index);
            } else {
                index += 1;
            }
        }
        while self.runs.len() > MAX_RUNS || self.chars > MAX_CHARS {
            self.remove(0);
        }
    }
    pub(crate) fn remember(&mut self, original: &Value, persisted: &Value, now: u64) {
        let (Some(id), Some(seq), Some(kind)) = (
            original["runId"].as_str(),
            original["seq"].as_u64(),
            original["kind"].as_str(),
        ) else {
            return;
        };
        if original != persisted {
            let encoded = codevalanche_projects::fs::json_stringify(original, false);
            let chars = encoded.encode_utf16().count();
            if chars <= MAX_CHARS {
                let index = self
                    .runs
                    .iter()
                    .position(|run| run.id == id)
                    .unwrap_or_else(|| {
                        self.runs.push_back(Run {
                            id: id.into(),
                            entries: HashMap::new(),
                            ended_at: None,
                        });
                        self.runs.len() - 1
                    });
                let entry = Entry {
                    kind: kind.into(),
                    original: encoded,
                    persisted: codevalanche_projects::fs::json_stringify(persisted, false),
                    chars,
                };
                if let Some(previous) = self.runs[index].entries.insert(seq, entry) {
                    self.chars -= previous.chars;
                }
                self.chars += chars;
            }
        }
        if matches!(kind, "run.finished" | "run.failed" | "run.cancelled") {
            if let Some(run) = self.runs.iter_mut().find(|run| run.id == id) {
                run.ended_at = Some(now);
            }
        }
        self.sweep(now);
    }
    pub(crate) fn encode(&mut self, event: &Value, canonical: &str, now: u64) -> Option<String> {
        self.sweep(now);
        let run = self.runs.iter().find(|run| event["runId"] == run.id)?;
        let entry = run.entries.get(&event["seq"].as_u64()?)?;
        (event["kind"] == entry.kind && canonical == entry.persisted)
            .then(|| entry.original.clone())
    }
}

#[cfg(test)]
#[path = "store_live_tests.rs"]
mod tests;

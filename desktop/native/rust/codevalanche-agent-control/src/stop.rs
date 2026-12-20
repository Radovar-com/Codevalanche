//! Snapshot the answer when the source aborts, never when it arrives later.
use crate::js_trim;
use std::collections::VecDeque;

#[derive(Default)]
pub struct AnsweredRuns {
    runs: VecDeque<String>,
}
impl AnsweredRuns {
    pub fn note(&mut self, run_id: &str) {
        let id = js_trim(run_id);
        if id.is_empty() {
            return;
        }
        self.runs.retain(|r| r != id);
        self.runs.push_back(id.into());
        while self.runs.len() > 64 {
            self.runs.pop_front();
        }
    }
    pub fn contains(&self, run_id: &str) -> bool {
        self.runs.iter().any(|r| r == js_trim(run_id))
    }
}

/// Register before any provider work. Call `abort` synchronously in the source
/// abort event with the stop marker and the provider's completed-answer fact.
pub struct AnsweredAtStop {
    aborted: bool,
    verdict: Option<bool>,
}
impl AnsweredAtStop {
    pub fn watch(pre_aborted: bool) -> Self {
        Self {
            aborted: pre_aborted,
            verdict: pre_aborted.then_some(false),
        }
    }
    pub fn abort(&mut self, is_stop: bool, has_answer: bool) -> bool {
        self.aborted = true;
        *self.verdict.get_or_insert(is_stop && has_answer)
    }
    pub fn answered_at_stop(&self) -> bool {
        self.aborted && self.verdict.unwrap_or(false)
    }
}

/// Post-answer work follows internal aborts, while the person's Stop leaves it
/// alive so continuity/checks can finish with the answer already shown.
pub struct AbortFollower {
    source_aborted: bool,
    aborted: bool,
}
impl AbortFollower {
    pub fn watch(pre_aborted: bool, is_stop: bool) -> Self {
        Self {
            source_aborted: pre_aborted,
            aborted: pre_aborted && !is_stop,
        }
    }
    pub fn abort(&mut self, is_stop: bool) {
        if !self.source_aborted {
            self.source_aborted = true;
            self.aborted = !is_stop
        }
    }
    pub fn is_aborted(&self) -> bool {
        self.aborted
    }
}

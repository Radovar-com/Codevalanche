//! Prepare a bounded replacement from the staged walk, without touching
//! the published index. Only the writer's full verification can admit it.
use super::*;
use crate::projection_legacy_strings::ShadowStrings;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub(crate) struct StagedReplay {
    index: Index,
    held: HashSet<String>,
    shadows: Arc<ShadowStrings>,
    digest: Sha256,
}

pub(super) fn histories(index: &Index) -> HashSet<String> {
    index
        .runs
        .iter()
        .filter(|(_, run)| run.history_loaded)
        .map(|(id, _)| id.clone())
        .collect()
}

impl RuntimeStore {
    pub(crate) fn stage_replay(&self, bytes: u64) -> Option<StagedReplay> {
        // For very large journals use the original one-index streaming swap.
        if bytes > snapshot::codec::MAX_RAW_BYTES {
            return None;
        }
        let held = histories(&*self.lock().ok()?);
        let shadows = self.legacy.shadows().ok()?;
        let index = build_index(Vec::new(), &shadows).ok()?;
        Some(StagedReplay {
            index,
            held,
            shadows,
            digest: Sha256::new(),
        })
    }
}

impl StagedReplay {
    pub(crate) fn push(&mut self, line: &[u8], event: Value) -> AgentResult<()> {
        self.digest.update(line);
        fold_line(&mut self.index, &self.shadows, &self.held, event)
    }

    pub(super) fn compatible(&self, held: &HashSet<String>, shadows: &Arc<ShadowStrings>) -> bool {
        &self.held == held && Arc::ptr_eq(&self.shadows, shadows)
    }

    pub(super) fn verify(
        mut self,
        journal: &mut codevalanche_agent_durable_writer::Journal,
    ) -> AgentResult<Index> {
        journal
            .verify_replayed_events(self.digest.finalize().into())
            .map_err(|reason| AgentError::new(503, "journal_unavailable", reason))?;
        replay_end(&mut self.index);
        Ok(self.index)
    }
}

pub(super) fn fold_line(
    index: &mut Index,
    shadows: &Arc<ShadowStrings>,
    held: &HashSet<String>,
    event: Value,
) -> AgentResult<()> {
    let position = replay_one(index, event, shadows)?;
    let (id, run) = &mut index.runs[position];
    if !run.control {
        // A terminal run cannot receive another envelope on this walk.
        if run.summary["terminal"] == true {
            run.defer_details()?;
        }
        if !held.contains(id) {
            run.events = Vec::new();
            run.history_loaded = false;
        }
    }
    Ok(())
}

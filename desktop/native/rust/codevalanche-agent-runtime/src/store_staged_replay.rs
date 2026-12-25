//! The runs an archive pass rewrote, folded from its verified new journal
//! before the swap, outside every lock (n10 H2.6). At the swap they take the
//! place of the same runs in the published index; every other run's lines
//! stayed as they were, so its state does too, with whatever was appended
//! while the pass ran. Holding only these, without their histories, keeps a
//! pass far below a second whole index (it was 624 MB on 200,000 events).
use super::*;
use crate::projection_legacy_strings::ShadowStrings;
use codevalanche_agent_durable_writer::{FileVersion, Journal, ReplayVerifier, Rewritten};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

/// The journal text whose events may stay held beside the published index:
/// events take about ten times their text in memory. Past this the rewritten
/// runs' histories are read from the journal again when they are opened.
const MAX_KEPT_BYTES: u64 = 4 * 1024 * 1024;

pub(crate) struct StagedReplay {
    index: Index,
    rewritten: HashSet<String>,
    /// The rewritten runs whose history is held now.
    held: HashSet<String>,
    kept: u64,
    shadows: Arc<ShadowStrings>,
    lines: HashMap<String, Vec<(u64, u32)>>,
    bytes: u64,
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
    pub(crate) fn stage_replay(&self, rewritten: HashSet<String>) -> AgentResult<StagedReplay> {
        let mut held = histories(&*self.lock()?);
        held.retain(|run| rewritten.contains(run));
        let shadows = self.legacy.shadows()?;
        Ok(StagedReplay {
            index: build_index(Vec::new(), &shadows)?,
            rewritten,
            held,
            kept: 0,
            shadows,
            lines: HashMap::new(),
            bytes: 0,
            digest: Sha256::new(),
        })
    }
}

impl StagedReplay {
    /// One verified line of the new journal, in order.
    pub(crate) fn push(&mut self, line: &[u8], event: Value) -> AgentResult<()> {
        self.digest.update(line);
        let place = (self.bytes, u32::try_from(line.len()).map_err(|_| unknown())?);
        self.bytes += line.len() as u64;
        let run = text(&event["runId"]);
        match self.lines.get_mut(run) {
            Some(lines) => lines.push(place),
            None => {
                self.lines.insert(run.to_owned(), vec![place]);
            }
        }
        if !self.rewritten.contains(run) {
            return Ok(());
        }
        if self.held.contains(run) {
            self.kept += line.len() as u64;
            if self.kept > MAX_KEPT_BYTES {
                self.held.clear();
                for (_, run) in &mut self.index.runs {
                    run.events = Vec::new();
                    run.history_loaded = false;
                }
            }
        }
        fold_line(&mut self.index, &self.shadows, &self.held, event).map(|_| ())
    }

    /// The last of the work that does not need the store: all of `push` is done.
    pub(crate) fn finish(&mut self) -> AgentResult<()> {
        replay_end(&mut self.index);
        for (id, run) in &mut self.index.runs {
            snapshot::prepare_part(id, run)?;
        }
        Ok(())
    }

    pub(crate) fn sha256(&self) -> [u8; 32] {
        self.digest.clone().finalize().into()
    }

    #[cfg(test)]
    pub(super) fn hold(&mut self, run: &str) {
        self.held.insert(run.to_owned());
    }

    #[cfg(test)]
    pub(super) fn holds_history(&self, run: &str) -> bool {
        self.index.positions.get(run).is_some_and(|i| self.index.runs[*i].1.history_loaded)
    }

    /// Whether the published index still has exactly these runs' events. One
    /// that moved on was not finished, which the pass itself refuses.
    fn replaces(&self, index: &Index) -> bool {
        self.index.runs.len() == self.rewritten.len()
            && self.index.runs.iter().all(|(id, run)| {
                index.positions.get(id).is_some_and(|i| {
                    let now = &index.runs[*i].1;
                    !now.control && !run.control && now.event_count == run.event_count
                })
            })
    }

    /// Answers the runs as they were, to be dropped off the store lock.
    pub(super) fn publish(self, index: &mut Index, shadows: &Arc<ShadowStrings>) -> Vec<RunIndex> {
        let mut before = Vec::with_capacity(self.index.runs.len());
        for (id, mut run) in self.index.runs {
            let Some(position) = index.positions.get(&id).copied() else { continue };
            if !Arc::ptr_eq(&run.projection.shadows, shadows) {
                run.projection.shadows = shadows.clone();
                run.snapshot_part = None;
            }
            before.push(std::mem::replace(&mut index.runs[position].1, run));
        }
        index.send_prompts = None;
        before
    }
}

/// How the live journal is after the work of `publish_swap`.
pub(crate) enum Swapped {
    /// Nothing moved, or a kill was simulated.
    No,
    /// The files moved and nothing vouches for them: walk them here.
    Unverified,
    /// The new journal the pass verified is the live one.
    Verified(Box<VerifiedSwap>),
}

pub(crate) struct VerifiedSwap {
    pub staged: StagedReplay,
    pub head: Value,
    pub events: FileVersion,
    /// The old and the new length of what the pass rewrote.
    pub old_bytes: u64,
    /// The digest of the whole live file: the rewritten part, then what was
    /// appended while the pass ran.
    pub sha256: [u8; 32],
}

impl VerifiedSwap {
    /// The writer goes on from the new files. `None`: it would not, and must walk them.
    pub(super) fn adopt(mut self, index: &Index, journal: &mut Journal) -> Option<(StagedReplay, LiveCheck)> {
        if !self.staged.replaces(index) {
            return None;
        }
        journal
            .adopt_rewritten(Rewritten {
                head: self.head,
                events: self.events,
                old_bytes: self.old_bytes,
                new_bytes: self.staged.bytes,
                lines: std::mem::take(&mut self.staged.lines),
            })
            .ok()?;
        let reader = crate::store_archive::LegacyReader::new();
        let verifier = journal.replay_verifier(Some(Box::new(reader.clone())), self.sha256);
        Some((self.staged, LiveCheck { verifier, reader }))
    }
}

/// The full verification of the live files the writer went on from. It runs
/// with no lock held; until it is done the pass keeps its backup.
pub(crate) struct LiveCheck {
    verifier: ReplayVerifier,
    reader: crate::store_archive::LegacyReader,
}

/// What `publish_swap` left to do.
pub(crate) enum Published {
    /// The live files were walked on the writer's thread; what that found.
    Walked(Result<(), String>),
    Check(LiveCheck),
}

impl RuntimeStore {
    pub(crate) fn check_live(&self, check: LiveCheck) -> Result<(), String> {
        match check.verifier.verify() {
            Ok(()) => {
                self.legacy.take_archive_facts_of(&check.reader);
                self.refresh_state_snapshot();
                Ok(())
            }
            // The app is closing: the next opening verifies the journal.
            Err(reason) if reason == CHECK_CANCELLED => Err(reason),
            Err(reason) => {
                if let Ok(mut index) = self.index.lock() {
                    index.unavailable = Some(unknown());
                }
                if let Some(writer) = &self.writer {
                    let _ = writer.exclusive(|journal| journal.distrust_files());
                }
                self.run_wakes.changed_store();
                Err(reason)
            }
        }
    }
}
pub(crate) const CHECK_CANCELLED: &str = "journal_verification_cancelled";

pub(super) fn fold_line(
    index: &mut Index,
    shadows: &Arc<ShadowStrings>,
    held: &HashSet<String>,
    event: Value,
) -> AgentResult<usize> {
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
    Ok(position)
}

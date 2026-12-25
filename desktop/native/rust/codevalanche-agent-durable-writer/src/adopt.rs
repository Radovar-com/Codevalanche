//! Taking over a rewritten `events.jsonl` without walking it on the writer's
//! thread (n10 H2.6: a message sent while a large archive pass published
//! waited 6-7 s for that walk).
//!
//! The pass verified the new file before the swap, off this thread. A rename
//! keeps a file's length and modification time, so while the live file still
//! has those of the verified one, and the audit file is still the one this
//! writer vouched for, nothing is left to read here. The live files are then
//! walked in full by a [`ReplayVerifier`], also off this thread, before the
//! pass lets go of its backup.
use super::*;

/// A plain file's length and modification time; see `VerifiedFiles`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct FileVersion(FileStamp);
impl FileVersion {
    pub fn read(path: &Path) -> Option<Self> {
        stamp(path).map(Self)
    }
    pub fn bytes(&self) -> u64 {
        self.0.len
    }
}

/// A rewritten events file, now the live one, and what the walk before the
/// swap found in it.
pub struct Rewritten {
    /// The head the swap committed.
    pub head: Value,
    /// The new file as it was when it was last verified or extended.
    pub events: FileVersion,
    /// How long the rewritten prefix was in the old file, and is in the new.
    pub old_bytes: u64,
    pub new_bytes: u64,
    /// Offset and length of each line of that prefix, by run, in log order.
    pub lines: HashMap<String, Vec<(u64, u32)>>,
}

impl Journal {
    /// Whether the files on disk are exactly what a complete walk, or this
    /// writer's own commits since, left there.
    pub fn committed_files_unchanged(&self) -> bool {
        self.unchanged_since_verified()
    }

    /// Goes on from a swap that only rewrote lines this writer had verified.
    /// Any doubt is an error that changed nothing: the caller walks the live
    /// journal, as after any other change on disk.
    pub fn adopt_rewritten(&mut self, new: Rewritten) -> Result<()> {
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        self.verify_secret()?;
        let audit = self.verified_files.as_ref().filter(|v| v.head == self.head).ok_or("journal_rewrite_not_verified")?.audit;
        let old = self.line_index.as_ref().ok_or("journal_rewrite_not_verified")?;
        for pending in ["events.transaction.json", "events.compaction.json"] {
            if !matches!(self.root.join(pending).try_exists(), Ok(false)) {
                return Err("journal_transaction_pending".into());
            }
        }
        let h = disk::json(&self.root.join("events.head.json"))?;
        if h != new.head || h != disk::json(&self.anchor)? {
            return Err("journal_anchor_mismatch".into());
        }
        signed(&h, &self.secret)?;
        // The same events in the same audit chain; only the text differs.
        if ["v", "logId", "keyId", "algorithm", "eventCount", "lastMac", "auditBytes"].iter().any(|k| h[*k] != self.head[*k])
            || old.lines != integer(&h["eventCount"])?
            || new.events.bytes() != integer(&h["eventsBytes"])?
            || self.stamps() != Some((new.events.0, audit))
        {
            return Err("journal_rewrite_mismatch".into());
        }
        // What was appended while the pass ran follows the rewritten prefix.
        let mut lines = new.lines;
        for (run, placed) in &old.runs {
            let after = placed.partition_point(|(offset, _)| *offset < new.old_bytes);
            if after < placed.len() {
                let moved = placed[after..].iter().map(|(offset, length)| (offset - new.old_bytes + new.new_bytes, *length));
                match lines.get_mut(run) {
                    Some(lines) => lines.extend(moved),
                    None => {
                        lines.insert(run.clone(), moved.collect());
                    }
                }
            }
        }
        let count = old.lines;
        if lines.len() != old.runs.len() || lines.values().map(|l| l.len() as u64).sum::<u64>() != count {
            return Err("journal_rewrite_mismatch".into());
        }
        if let Some(legacy) = &mut self.legacy {
            legacy.adopt(&self.root, &verifier(&self.root, &self.secret, &self.manifest))?;
        }
        self.verified_files = Some(VerifiedFiles { head: h.clone(), events: new.events.0, audit });
        self.head = h;
        self.line_index = Some(LineIndex { lines: count, runs: lines });
        self.line_generation += 1;
        Ok(())
    }

    /// Forgets that the files were verified: the next append walks them first.
    pub fn distrust_files(&mut self) {
        self.verified_files = None;
        self.line_index = None;
        self.line_generation += 1;
    }

    /// The writer's own verification of the journal as committed now, to run
    /// off its thread while it goes on appending. `legacy` is a reader of its own.
    pub fn replay_verifier(&self, legacy: Option<Box<dyn LegacyJournalReader>>, sha256: [u8; 32]) -> ReplayVerifier {
        ReplayVerifier {
            root: self.root.clone(),
            secret: self.secret.clone(),
            manifest: self.manifest.clone(),
            head: self.head.clone(),
            legacy,
            cancel: self.verification_cancel.clone(),
            sha256,
        }
    }
}

pub struct ReplayVerifier {
    root: PathBuf,
    secret: String,
    manifest: Value,
    head: Value,
    legacy: Option<Box<dyn LegacyJournalReader>>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    sha256: [u8; 32],
}
impl ReplayVerifier {
    /// Every line up to the head, and that those bytes have the digest.
    /// Writers only add after them.
    pub fn verify(mut self) -> Result<()> {
        verify_secret_material(&self.root, &self.manifest, &self.secret)?;
        ChainWalk {
            root: &self.root,
            secret: &self.secret,
            manifest: &self.manifest,
            legacy: &mut self.legacy,
            cancel: self.cancel.as_deref(),
        }
        .run(&self.head, true, None, Some(self.sha256))
        .map(|_| ())
    }
}

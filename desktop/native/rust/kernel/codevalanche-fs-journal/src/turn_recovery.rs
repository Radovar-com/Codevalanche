//! Recovery for one explicit user action is narrower than host restart recovery.
use super::*;

impl Snapshot {
    /// After a crash the system gives the owner's number to another program, which is not the
    /// owner. An owner whose start cannot be read stays alive.
    pub(super) fn owner_alive(&self) -> bool {
        let pid = self.record.owner_pid;
        process_alive(pid)
            && crate::process_start::may_have_written(pid, self.owner_start.as_deref(), self.record.updated_at_ms)
    }
}

impl TurnStore {
    pub(super) fn forget_restore(&self) -> FsResult<()> {
        atomic::remove_file_idempotent(&self.state.join("restore.json"))?;
        atomic::sync_dir(&self.state)
    }
    /// Whether the process that owns this turn still runs, not another one with its number.
    pub fn owner_alive(&self, turn: &TurnRecord) -> FsResult<bool> {
        let snapshot = self.read(&turn.id)?;
        Ok(snapshot.record.owner_pid == turn.owner_pid && snapshot.owner_alive())
    }

    /// The caller holds the project's recovery reservation. Recheck the exact
    /// interval under the writer lock so a resumed writer cannot be rolled back.
    pub fn recover_turn(
        &self,
        expected: &TurnRecord,
        now_ms: i64,
        owner_dead: bool,
        last_sign_ms: Option<i64>,
    ) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        let snapshot = self.read(&expected.id)?;
        if snapshot.record != *expected || (expected.status == TurnStatus::Active && !owner_dead) {
            return Err(FsError::new(FsErrorCode::LockBusy, "turn owner or interval changed"));
        }
        if self.state.join("rekey.json").exists() || self.state.join("handoff.json").exists() {
            return Err(FsError::new(FsErrorCode::LockBusy, "turn ownership transfer pending"));
        }
        if self.resume_restore(Some(&expected.id))?.is_none()
            && expected.status == TurnStatus::Active
        {
            // Closed first, so that only what it can be told to have changed goes back, with Redo.
            let crashed = super::crashed::Crashed { expected, last_sign_ms, or_lost: false };
            let closed = self.finish_locked(&expected.id, now_ms, Some(crashed))?;
            if closed.changes.is_empty() {
                return Ok(closed);
            }
            return self.transition_locked(&expected.id, TurnStatus::Complete, TurnStatus::Undone, now_ms, None);
        }
        Ok(self.read(&expected.id)?.record)
    }

    fn resume_restore(&self, selected: Option<&str>) -> FsResult<Option<String>> {
        let pending = self.state.join("restore.json");
        if !pending.try_exists().map_err(io_error)? {
            return Ok(None);
        }
        let mut intent: RestoreIntent = read_json(&pending, &self.limits)?;
        if selected.is_some_and(|id| id != intent.id) {
            return Err(FsError::new(
                FsErrorCode::LockBusy,
                "a different turn has a pending restore",
            ));
        }
        // Killed after the end was written: the files are already where they were asked to be, and
        // what changed since is the person's. Only this note of it was left behind.
        let snapshot = self.read(&intent.id)?;
        if snapshot.record.status == intent.status {
            self.cleanup_restore_stages(&intent)?;
            self.forget_restore()?;
            return Ok(Some(intent.id));
        }
        // A durable intent may predate the internal-path exclusion, or the one of a busy name in
        // another case.
        intent.paths.retain(|path| !is_internal_path(path) && !is_volatile(&snapshot.volatile, path));
        let twins = self.twins(&snapshot.before, snapshot.after.as_ref().unwrap_or(&intent.source))?;
        intent.paths.retain(|path| !twins.contains(path));
        intent.source.retain(|path, _| !twins.contains(path));
        self.verify_tree_blobs(&intent.target, &intent.paths)?;
        // Only a previously interrupted replay can have unpublished stages.
        self.cleanup_restore_stages(&intent)?;
        self.keep_later_edits(&mut intent)?;
        self.apply_intent(&intent)?;
        Ok(Some(intent.id))
    }

    /// Whether an Undo or Redo of this turn stopped halfway. Whoever ran it is
    /// gone, since it would still hold the lock this takes.
    pub fn restore_pending(&self, id: &str) -> FsResult<bool> {
        let _guard = self.guard(clock_ms())?;
        let pending = self.state.join("restore.json");
        if !pending.try_exists().map_err(io_error)? {
            return Ok(false);
        }
        let intent: RestoreIntent = read_json(&pending, &self.limits)?;
        Ok(intent.id == id)
    }

    /// Ends an Undo, Redo or restore cut off by a crash, for a caller that has
    /// to look at the turns before it begins its own.
    pub fn settle_interrupted_restore(&self, now_ms: i64) -> FsResult<()> {
        let _guard = self.guard(now_ms)?;
        self.settle_restore().map(drop)
    }

    /// Under the writer lock, before a new interval or another Undo: an Undo
    /// or Redo cut off by a crash goes to its end first. Left halfway, it kept
    /// the folder mixed and refused every later turn.
    pub(super) fn settle_restore(&self) -> FsResult<Option<String>> {
        if self.state.join("rekey.json").exists() || self.state.join("handoff.json").exists() {
            self.require_no_pending()?;
        }
        self.resume_restore(None).map_err(|error| match error.code {
            // An intent that cannot be read is never guessed at: it still refuses.
            FsErrorCode::JournalCorrupt => state_error("recover interrupted restore before continuing"),
            _ => error,
        })
    }

    /// A file edited after the crash holds neither the old nor the new
    /// content: it stays as the person left it, and the rest is finished.
    fn keep_later_edits(&self, intent: &mut RestoreIntent) -> FsResult<()> {
        let mut kept = BTreeSet::new();
        let mut blocked = BTreeSet::new();
        for path in &intent.paths {
            // Parents come first. A file in place of a folder also blocks every
            // name below it, including the destination of a move checked next.
            if !blocked.is_empty() && path.ancestors().skip(1).any(|p| blocked.contains(p)) {
                kept.insert(path.clone());
                continue;
            }
            let actual = self.current_node(path)?;
            if actual.is_some()
                && !node_matches_replay(actual.as_ref(), intent.source.get(path))
                && !node_matches_replay(actual.as_ref(), intent.target.get(path))
            {
                kept.insert(path.clone());
                if actual.is_some_and(|node| node.kind != NodeKind::Directory) {
                    blocked.insert(path.as_path());
                }
            }
        }
        // Where the restore was to take a file back to is the person's now, and
        // its other name is already gone: that name gets it back, or its
        // content would be nowhere in the folder.
        let mut stays = BTreeSet::new();
        for change in diff(&intent.source, &intent.target, &intent.volatile) {
            let Some(from) = change.from_path.filter(|_| kept.contains(&change.path)) else { continue };
            if self.current_node(&from)?.is_some() {
                continue;
            }
            for path in from.ancestors().filter(|path| !path.as_os_str().is_empty()) {
                if let Some(node) = intent.source.get(path).filter(|_| !intent.target.contains_key(path)) {
                    intent.target.insert(path.to_path_buf(), node.clone());
                    stays.insert(path.to_path_buf());
                }
            }
        }
        self.verify_tree_blobs(&intent.target, &stays)?;
        let changes = self.read(&intent.id)?.record.changes;
        // A renamed file is one file: its two names stay or go back together.
        for change in &changes {
            if let Some(from) = &change.from_path {
                if kept.contains(from) || kept.contains(&change.path) {
                    kept.extend([from, &change.path].map(|path| path.clone()).into_iter().filter(|path| intent.paths.contains(path) && !stays.contains(path)));
                }
            }
        }
        // A folder this restore would remove stays while it holds a kept file
        // or one that was not there; children come before their parents.
        for path in intent.paths.iter().rev() {
            let folder = |node: Option<&Node>| node.is_some_and(|n| n.kind == NodeKind::Directory);
            if folder(intent.target.get(path))
                || !folder(intent.source.get(path))
                || !folder(self.current_node(path)?.as_ref())
            {
                continue;
            }
            for name in self.filesystem.names(path)? {
                let child = path.join(name);
                if kept.contains(&child) || !intent.paths.contains(&child) {
                    kept.insert(path.clone());
                    break;
                }
            }
        }
        if kept.is_empty() {
            return Ok(());
        }
        intent.paths.retain(|path| !kept.contains(path));
        if intent.status == TurnStatus::Undone {
            // The record says which files went back, as after a chosen Undo.
            let chosen = std::mem::take(&mut intent.selection);
            intent.selection = changes
                .into_iter()
                .map(|change| change.path)
                .filter(|path| (chosen.is_empty() || chosen.contains(path)) && !kept.contains(path) && !stays.contains(path))
                .collect();
            if intent.selection.is_empty() {
                intent.status = TurnStatus::Complete;
            }
        }
        Ok(())
    }

    fn interrupt(&self, mut snapshot: Snapshot, now_ms: i64) -> FsResult<()> {
        if snapshot.shared && snapshot.record.scope.is_empty() {
            // Another run wrote here since. Putting the folder back would take
            // its work too: the turn ends as `finish` ends a shared one.
            snapshot.record.status = TurnStatus::Complete;
            snapshot.record.updated_at_ms = now_ms;
            snapshot.record.changes.clear();
            snapshot.after = None;
            return self.save(&snapshot);
        }
        let (mut current, mut volatile, _, ignored) =
            self.stable_capture_in(&self.blobs.remembering(), &snapshot.record.scope, !snapshot.outside_unwatched)?;
        volatile.extend(snapshot.volatile.iter().cloned());
        self.keep_baseline(&snapshot.before, &snapshot.ignored, &mut current, &ignored, &mut volatile)?;
        let paths = restore_paths(&current, &snapshot.before, &volatile);
        self.verify_tree_blobs(&snapshot.before, &paths)?;
        let intent = RestoreIntent {
            existing_stages: BTreeSet::new(),
            id: snapshot.record.id.clone(),
            source: current,
            target: snapshot.before,
            paths,
            status: TurnStatus::Interrupted,
            selection: BTreeSet::new(),
            at_ms: now_ms,
            volatile,
        };
        let intent = self.persist_restore(intent)?;
        self.event("recovery:intent-durable");
        self.apply_intent(&intent)?;
        Ok(())
    }

    pub fn recover(&self, now_ms: i64) -> FsResult<TurnRecoveryReport> {
        self.recover_with_dead_owners(now_ms, &[])
    }
    pub fn recover_with_dead_owners(
        &self,
        now_ms: i64,
        dead_owners: &[u32],
    ) -> FsResult<TurnRecoveryReport> {
        let _guard = self.guard(now_ms)?;
        self.cleanup_state_stages()?;
        let mut report = TurnRecoveryReport::default();
        if let Some(id) = self.resume_restore(None)? {
            report.completed.push(id);
        }
        for owner in self.owners()? {
            let snapshot = self.read(&owner.id)?;
            if !dead_owners.contains(&owner.owner_pid) && snapshot.owner_alive() {
                report.active.push(owner.id);
                continue;
            }
            self.interrupt(snapshot, now_ms)?;
            report.interrupted.push(owner.id);
        }
        Ok(report)
    }
}
